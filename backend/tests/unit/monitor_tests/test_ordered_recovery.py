"""Behavior tests for persistence, native lifecycle intent and startup gates."""
from dataclasses import replace

import pytest

from docker_monitor.ordered_recovery import (
    ContainerView, OrderedRecovery, RecoveryConfig, RecoveryStore, Rule,
)


class Clock:
    now = 1000.0

    def __call__(self):
        return self.now


class Docker:
    def __init__(self, clock, containers):
        self.clock = clock
        self.containers = {c.id: c for c in containers}
        self.history = []
        self.starts = []
        self.fail = set()

    async def snapshot(self):
        return list(self.containers.values())

    async def events(self, since, until):
        return [e for e in self.history if since <= e['timeNano'] / 10**9 <= until]

    async def inspect(self, cid):
        return self.containers[cid]

    async def start(self, cid):
        self.starts.append(cid)
        if cid in self.fail:
            raise RuntimeError('start failed')
        self.containers[cid] = replace(self.containers[cid], status='running', started=self.clock())
        self.event(cid, 'start')

    def event(self, cid, action, **attributes):
        self.history.append({'id': cid, 'Action': action, 'timeNano': int(self.clock() * 10**9),
                             'Actor': {'ID': cid, 'Attributes': attributes}})


@pytest.fixture
def rig(tmp_path):
    clock = Clock()
    db = RecoveryStore(tmp_path / 'state.db')
    config = RecoveryConfig(shutdown_marker=str(tmp_path / 'shutdown'), event_grace=1)
    adapter = Docker(clock, [ContainerView('db', 'db', 'running', started=900),
                             ContainerView('app', 'app', 'running', started=900)])
    controller = OrderedRecovery(config, db, adapter, 'boot-one', clock)
    yield controller, adapter, clock
    db.close()


async def reboot(controller, adapter, clock, **config):
    await controller.tick()  # Persist running intent before an abrupt loss.
    adapter.containers = {k: replace(c, status='exited') for k, c in adapter.containers.items()}
    clock.now += 20
    return OrderedRecovery(controller.config.model_copy(update=config), controller.store,
                           adapter, 'boot-two', clock)


@pytest.mark.asyncio
async def test_sequential_start_waits_for_health(rig):
    ctl, docker, clock = rig
    ctl = await reboot(ctl, docker, clock, rules=[Rule(name='db', order=10), Rule(name='app', order=20, after=['db'])])
    docker.containers['db'].health = 'starting'
    await ctl.tick()
    assert docker.starts == ['db']
    clock.now += 5
    await ctl.tick()
    assert docker.starts == ['db']
    docker.containers['db'].health = 'healthy'
    await ctl.tick()
    assert docker.starts == ['db', 'app']


@pytest.mark.asyncio
async def test_manual_stop_persists_across_reboot(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    clock.now += 1
    docker.event('app', 'kill', signal='15')
    await ctl.tick()  # A slow graceful stop still reports running.
    clock.now += 5
    await ctl.tick()
    assert not ctl.data['containers']['app']['wanted']
    docker.containers['app'].status = 'exited'
    docker.event('app', 'stop')
    await ctl.tick()
    ctl = await reboot(ctl, docker, clock)
    await ctl.tick()
    assert docker.starts == ['db']
    clock.now += 10
    await ctl.tick()
    assert docker.starts == ['db']


@pytest.mark.asyncio
async def test_manual_start_reenables_crash_recovery(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    clock.now += 1
    docker.event('app', 'stop')
    docker.containers['app'].status = 'exited'
    await ctl.tick()
    clock.now += 2
    await docker.start('app')
    await ctl.tick()
    clock.now += 2
    docker.containers['app'].status = 'exited'
    docker.event('app', 'die', exitCode='42')
    await ctl.tick()
    clock.now += 2
    await ctl.tick()
    assert docker.starts == ['app', 'app']


@pytest.mark.asyncio
async def test_down_and_recreate_does_not_reuse_old_intent(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    clock.now += 1
    docker.event('app', 'destroy')
    del docker.containers['app']
    docker.containers['new-id'] = ContainerView('new-id', 'app', 'created')
    await ctl.tick()
    clock.now += 10
    await ctl.tick()
    assert docker.starts == []
    assert 'app' not in ctl.data['containers']
    await docker.start('new-id')
    await ctl.tick()
    assert ctl.data['containers']['new-id']['wanted']


@pytest.mark.asyncio
async def test_default_order_adopts_new_running_container(rig):
    ctl, docker, clock = rig
    docker.containers['new'] = ContainerView('new', 'new-service', 'running')
    ctl = await reboot(ctl, docker, clock, rules=[Rule(name='db', order=1)])
    for _ in range(3):
        await ctl.tick()
        clock.now += 5
    assert docker.starts == ['db', 'app', 'new']


@pytest.mark.asyncio
async def test_failed_dependency_does_not_block_independent_service(rig):
    ctl, docker, clock = rig
    docker.containers['independent'] = ContainerView('independent', 'independent', 'running')
    ctl = await reboot(ctl, docker, clock, rules=[Rule(name='db', order=1), Rule(name='app', order=2, after=['db'])])
    docker.fail.add('db')
    await ctl.tick()
    clock.now += 2
    await ctl.tick()
    assert docker.starts == ['db', 'independent']
    assert next(r for r in ctl.rows if r['name'] == 'app')['reason'] == 'Waiting for: db'


@pytest.mark.asyncio
async def test_native_policy_is_never_modified_or_started(rig):
    ctl, docker, clock = rig
    docker.containers['db'].policy = 'unless-stopped'
    ctl = await reboot(ctl, docker, clock)
    await ctl.tick()
    assert docker.starts == ['app']
    assert docker.containers['db'].policy == 'unless-stopped'


@pytest.mark.asyncio
async def test_shutdown_freeze_preserves_running_intent(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    from pathlib import Path
    Path(ctl.config.shutdown_marker).write_text('boot-one')
    docker.containers['app'].status = 'exited'
    clock.now += 1
    docker.event('app', 'stop')
    await ctl.tick()
    assert ctl.frozen and ctl.data['containers']['app']['wanted']
    clock.now += 10
    next_boot = OrderedRecovery(ctl.config, ctl.store, docker, 'boot-two', clock)
    await next_boot.tick()
    assert docker.starts == ['app']


@pytest.mark.asyncio
async def test_offline_unknown_exit_requires_manual_start(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    docker.containers['app'].status = 'exited'
    clock.now += 10
    restarted = OrderedRecovery(ctl.config, ctl.store, docker, 'boot-one', clock)
    await restarted.tick()
    assert docker.starts == []
    assert not restarted.data['containers']['app']['wanted']


@pytest.mark.asyncio
async def test_retry_budget_survives_controller_restart(rig):
    ctl, docker, clock = rig
    ctl = await reboot(ctl, docker, clock, max_attempts=2, retry_delay=1)
    docker.fail.add('app')
    await ctl.tick()
    clock.now += 2
    await ctl.tick()
    assert docker.starts == ['app', 'app']
    restarted = OrderedRecovery(ctl.config, ctl.store, docker, 'boot-two', clock)
    clock.now += 2
    await restarted.tick()
    assert docker.starts.count('app') == 2


@pytest.mark.asyncio
async def test_signal_for_reload_does_not_disable_recovery(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    clock.now += 1
    docker.event('app', 'kill', signal='1')
    await ctl.tick()
    assert ctl.data['containers']['app']['wanted']


def test_state_file_rejects_second_controller(tmp_path):
    store = RecoveryStore(tmp_path / 'state.db')
    try:
        with pytest.raises(RuntimeError, match='Another ordered'):
            RecoveryStore(tmp_path / 'state.db')
    finally:
        store.close()


@pytest.mark.asyncio
async def test_crash_loop_exhausts_budget_without_reset_on_automatic_start(rig):
    ctl, docker, clock = rig
    ctl = await reboot(ctl, docker, clock, max_attempts=2, retry_delay=1)
    await ctl.tick()
    clock.now += 1
    docker.containers['app'].status = 'exited'
    docker.event('app', 'die')
    await ctl.tick()
    clock.now += 3
    await ctl.tick()
    clock.now += 1
    docker.containers['app'].status = 'exited'
    docker.event('app', 'die')
    await ctl.tick()
    clock.now += 3
    await ctl.tick()
    assert docker.starts.count('app') == 2
    assert ctl.data['containers']['app']['attempts'] == 2


@pytest.mark.asyncio
async def test_history_overflow_never_revives_stopped_containers(rig):
    ctl, docker, clock = rig
    await ctl.tick()
    clock.now += 1
    docker.containers['app'].status = 'exited'
    docker.event('app', 'start')  # A surviving old start must not override the gap.
    for i in range(256):
        docker.event('unrelated-image', 'pull')
    await ctl.tick()
    clock.now += 5
    await ctl.tick()
    assert not docker.starts and not ctl.data['containers']['app']['wanted']


@pytest.mark.asyncio
async def test_controller_restart_preserves_readiness_gate(rig):
    ctl, docker, clock = rig
    ctl = await reboot(ctl, docker, clock, rules=[Rule(name='db', order=1)])
    docker.containers['db'].health = 'starting'
    await ctl.tick()
    assert docker.starts == ['db']
    restarted = OrderedRecovery(ctl.config, ctl.store, docker, 'boot-two', clock)
    clock.now += 5
    await restarted.tick()
    assert docker.starts == ['db']
    docker.containers['db'].health = 'healthy'
    await restarted.tick()
    assert docker.starts == ['db', 'app']


@pytest.mark.asyncio
async def test_guard_waits_for_controller_acknowledgement(rig):
    import asyncio
    import importlib.util
    from pathlib import Path
    ctl, docker, clock = rig
    await ctl.tick()
    path = Path(__file__).resolve().parents[4] / 'deploy/ordered-recovery/shutdown_guard.py'
    spec = importlib.util.spec_from_file_location('shutdown_guard', path)
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    directory = Path(ctl.config.shutdown_marker).parent
    # The production marker uses this canonical filename.
    ctl.config.shutdown_marker = str(directory / 'recovery-shutdown')
    task = asyncio.create_task(asyncio.to_thread(guard.freeze, directory, 'boot-one', 2))
    # Use the real controller lock file, so the guard cannot shortcut its ack.
    real_store = RecoveryStore(directory / 'ordered-recovery.db')
    try:
        for _ in range(30):
            await asyncio.sleep(.02)
            await ctl.tick()
            if task.done():
                break
        await task
        assert ctl.frozen
        guard.thaw(directory)
        await ctl.tick()
        assert not ctl.frozen
    finally:
        real_store.close()
