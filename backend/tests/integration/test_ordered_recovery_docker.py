"""Opt-in Docker tests. Only labelled, disposable test containers are touched.

DOCKMON_TEST_DOCKER=1 python -m pytest tests/integration/test_ordered_recovery_docker.py
"""
import asyncio
import json
import os
import subprocess
import time
import uuid
from datetime import datetime

import docker
import pytest

from docker_monitor.ordered_recovery import (
    ContainerView, DockerRecoveryAdapter, OrderedRecovery, RecoveryConfig, RecoveryStore, Rule,
)

pytestmark = [pytest.mark.integration, pytest.mark.asyncio,
              pytest.mark.skipif(os.getenv('DOCKMON_TEST_DOCKER') != '1', reason='Explicit Docker test opt-in required')]

WORKER = '''import signal,sys,time,os
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
open('/tmp/started', 'w').write(str(time.time()))
while not os.path.exists('/tmp/crash'):
 time.sleep(.1)
os.remove('/tmp/crash')
sys.exit(42)
'''


class IsolatedAdapter(DockerRecoveryAdapter):
    def __init__(self, client, label):
        super().__init__(client)
        self.label = label
        self.starts = []
        self.ignore_before_ns = 0

    async def snapshot(self):
        def fetch():
            self.current_time = datetime.fromisoformat(self.client.info()['SystemTime'].replace('Z', '+00:00')).timestamp()
            return [ContainerView.from_attrs(c.attrs) for c in self.client.containers.list(
                all=True, filters={'label': self.label})]
        return await asyncio.to_thread(fetch)

    async def events(self, since, until):
        events = await super().events(since, until)
        return [e for e in events if e.get('Actor', {}).get('Attributes', {}).get('dockmon-test') == self.label.split('=', 1)[1]
                and e.get('timeNano', 0) > self.ignore_before_ns]

    async def start(self, cid):
        await super().start(cid)
        self.starts.append((cid, time.time()))


@pytest.fixture
def real_rig(tmp_path):
    client = docker.from_env()
    marker = uuid.uuid4().hex[:10]
    adapter = IsolatedAdapter(client, 'dockmon-test=' + marker)
    store = RecoveryStore(tmp_path / 'state.db')
    config = RecoveryConfig(shutdown_marker=str(tmp_path / 'shutdown'), event_grace=1,
                            retry_delay=1, max_attempts=3)
    controller = OrderedRecovery(config, store, adapter, 'test-boot', time.time)
    yield client, adapter, store, controller, marker, tmp_path
    for c in client.containers.list(all=True, filters={'label': adapter.label}):
        c.remove(force=True, v=True)
    store.close()
    client.close()


async def until(ctl, predicate, seconds=20):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        await ctl.tick()
        if predicate():
            return
        await asyncio.sleep(.25)
    raise AssertionError(f'Timed out: {ctl.rows}; error={ctl.error}')


async def test_native_stop_start_restart_and_process_crash(real_rig):
    client, adapter, store, ctl, marker, tmp_path = real_rig
    c = client.containers.run('python:3.13-slim', ['python', '-u', '-c', WORKER],
                             name='dockmon-test-' + marker, labels={'dockmon-test': marker}, detach=True)
    # Use a name that is not the DockMon self-exclusion prefix.
    c.rename('recovery-test-' + marker)
    await ctl.tick()
    await asyncio.to_thread(subprocess.run, ['docker', 'stop', '-t', '2', c.id], check=True, capture_output=True)
    for _ in range(12):
        await ctl.tick()
        await asyncio.sleep(.25)
    c.reload()
    assert c.status == 'exited' and adapter.starts == []
    assert not ctl.data['containers'][c.id]['wanted']

    await asyncio.to_thread(subprocess.run, ['docker', 'start', c.id], check=True, capture_output=True)
    await until(ctl, lambda: ctl.data['containers'][c.id]['wanted'])
    await asyncio.to_thread(subprocess.run, ['docker', 'restart', '-t', '2', c.id], check=True, capture_output=True)
    for _ in range(8):
        await ctl.tick()
        await asyncio.sleep(.25)
    assert adapter.starts == []
    assert ctl.data['containers'][c.id]['wanted']

    # Crash the application itself, without issuing a Docker stop/kill command.
    c.exec_run(['touch', '/tmp/crash'])
    await until(ctl, lambda: len(adapter.starts) == 1)
    c.reload()
    assert c.status == 'running'
    assert c.attrs['HostConfig']['RestartPolicy']['Name'] == 'no'


async def test_real_start_order_and_health_gate_from_durable_state(real_rig):
    client, adapter, store, ctl, marker, tmp_path = real_rig
    db_name, app_name = 'recovery-db-' + marker, 'recovery-app-' + marker
    health = {'test': ['CMD', 'python', '-c', "import time; assert time.time()-float(open('/tmp/started').read())>3"],
              'interval': 1_000_000_000, 'timeout': 1_000_000_000, 'retries': 10}
    db = client.containers.run('python:3.13-slim', ['python', '-u', '-c', WORKER],
        name=db_name, labels={'dockmon-test': marker}, healthcheck=health, detach=True)
    app = client.containers.run('python:3.13-slim', ['python', '-u', '-c', WORKER],
        name=app_name, labels={'dockmon-test': marker}, detach=True)
    await ctl.tick()
    # Simulate loss of the old engine's event buffer at a boot boundary. This
    # tests real container starts + persisted state, not an actual host reboot.
    db.stop(timeout=2)
    app.stop(timeout=2)
    adapter.ignore_before_ns = int(datetime.fromisoformat(
        client.info()['SystemTime'].replace('Z', '+00:00')).timestamp() * 10**9)
    config = ctl.config.model_copy(update={'rules': [Rule(name=db_name, order=10, settle=0),
        Rule(name=app_name, order=20, after=[db_name], settle=0)]})
    ctl = OrderedRecovery(config, store, adapter, 'next-test-boot', time.time)
    await until(ctl, lambda: len(adapter.starts) == 2)
    assert [cid for cid, _ in adapter.starts] == [db.id, app.id]
    assert adapter.starts[1][1] - adapter.starts[0][1] >= 3
    db.reload()
    assert db.attrs['State']['Health']['Status'] == 'healthy'


async def test_compose_down_up_and_recreate(real_rig):
    client, adapter, store, ctl, marker, tmp_path = real_rig
    compose = tmp_path / 'compose.json'
    compose.write_text(json.dumps({'services': {'worker': {'image': 'python:3.13-slim',
        'command': ['python', '-u', '-c', WORKER], 'restart': 'no', 'labels': {'dockmon-test': marker}}}}))
    args = ['docker', 'compose', '-p', 'recovery-' + marker, '-f', str(compose)]
    async def compose_run(*command):
        return await asyncio.to_thread(subprocess.run, args + list(command), check=True, capture_output=True)
    try:
        await compose_run('up', '-d')
        await ctl.tick()
        old = next(iter(ctl.data['containers']))
        await compose_run('down')
        await ctl.tick()
        assert old not in ctl.data['containers'] and adapter.starts == []
        await compose_run('up', '-d')
        await ctl.tick()
        new = next(iter(ctl.data['containers']))
        assert old != new and ctl.data['containers'][new]['wanted']
        await compose_run('up', '-d', '--force-recreate')
        await ctl.tick()
        recreated = next(iter(ctl.data['containers']))
        assert recreated != new and ctl.data['containers'][recreated]['wanted']
        assert adapter.starts == []
    finally:
        await compose_run('down', '--volumes')


async def test_background_worker_respects_slow_native_stop(real_rig):
    client, adapter, store, ctl, marker, tmp_path = real_rig
    worker = WORKER.replace('lambda *_: sys.exit(0)', 'lambda *_: (time.sleep(4), sys.exit(0))')
    c = client.containers.run('python:3.13-slim', ['python', '-u', '-c', worker],
        name='recovery-slow-' + marker, labels={'dockmon-test': marker}, detach=True)
    await ctl.tick()
    task = asyncio.create_task(ctl.run())
    try:
        await asyncio.to_thread(subprocess.run, ['docker', 'stop', '-t', '10', c.id], check=True, capture_output=True)
        await asyncio.sleep(4)
        c.reload()
        assert c.status == 'exited' and adapter.starts == []
        assert not ctl.data['containers'][c.id]['wanted']
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
