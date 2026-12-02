"""Fresh HTTP probe evidence for ordered recovery, separate from alert debouncing.

Evidence is deliberately ephemeral: after DockMon restarts, the regular HTTP
checker must observe the current container run again before recovery can proceed.
"""
import asyncio
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import time

from database import ContainerHttpHealthCheck
from utils.keys import make_composite_key, parse_composite_key


CONFIG_FIELDS = (
    "enabled", "check_from", "url", "method", "expected_status_codes",
    "timeout_seconds", "check_interval_seconds", "follow_redirects", "verify_ssl",
    "headers_json", "auth_config_json", "success_threshold",
)


def signature(config):
    # Never include URLs, headers or credentials in recovery API responses.
    values = {key: config.get(key) for key in CONFIG_FIELDS}
    return hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()


def lifetime(config):
    return config["check_interval_seconds"] + config["timeout_seconds"] + 10


@dataclass(frozen=True)
class Probe:
    container_id: str
    started: float
    signature: str


@dataclass
class Result:
    probe: Probe
    successes: int
    checked: float


class RecoveryHttpHealth:
    def __init__(self, monitor, clock=time.monotonic):
        self.monitor, self.clock = monitor, clock
        self.results: dict[str, Result] = {}

    async def begin(self, config):
        """Inspect before sending the request; cached monitor data is insufficient."""
        recovery = getattr(self.monitor, "ordered_recovery", None)
        key = config["container_id"]
        try:
            host_id, short_id = parse_composite_key(key)
            if (host_id != config["host_id"] or recovery is None
                    or recovery.uses_http_readiness(host_id, short_id) is not True):
                self.results.pop(key, None)
                return None
            client = self.monitor.clients[host_id]
            attrs = await asyncio.to_thread(lambda: client.containers.get(short_id).attrs)
            state = attrs["State"]
            started = datetime.fromisoformat(state["StartedAt"].replace("Z", "+00:00")).timestamp()
            if state["Status"] != "running" or not attrs["Id"].startswith(short_id) or started <= 0:
                self.results.pop(key, None)
                return None
            return Probe(attrs["Id"], started, signature(config))
        except Exception:
            # An HTTP response alone cannot establish which container run served it.
            self.results.pop(key, None)
            return None

    def record(self, config, probe, healthy):
        if probe is None:
            return
        key, now = config["container_id"], self.clock()
        previous = self.results.get(key)
        count = (previous.successes if previous and previous.probe == probe
                 and now - previous.checked <= lifetime(config) else 0)
        self.results[key] = Result(probe, count + 1 if healthy else 0, now)

    async def snapshot(self, host_id, views):
        def read():
            with self.monitor.db.get_session() as session:
                return {check.container_id: {key: getattr(check, key) for key in CONFIG_FIELDS}
                        for check in session.query(ContainerHttpHealthCheck).filter_by(host_id=host_id).all()}
        configs = await asyncio.to_thread(read)
        now = self.clock()
        for view in views:
            key = make_composite_key(host_id, view.id[:12])
            config = configs.get(key)
            view.http_ready = False
            view.http_configured = False
            if not config or not config["enabled"]:
                view.http_reason = "HTTP check missing or disabled"
                self.results.pop(key, None)
            elif config["check_from"] != "backend":
                view.http_reason = "HTTP check must run from DockMon"
                self.results.pop(key, None)
            else:
                view.http_configured = True
                result = self.results.get(key)
                expected = Probe(view.id, view.started, signature(config))
                if not result or result.probe != expected:
                    view.http_reason = "Waiting for HTTP check from this container start"
                elif now - result.checked > lifetime(config):
                    view.http_reason = "HTTP check result expired"
                elif result.successes < config["success_threshold"]:
                    view.http_reason = f"Waiting for HTTP successes: {result.successes}/{config['success_threshold']}"
                else:
                    view.http_ready = True
                    view.http_reason = ""
        # Container removals and disabled checks must not leave unbounded evidence.
        current = {make_composite_key(host_id, view.id[:12]) for view in views}
        for key in list(self.results):
            if key.startswith(host_id + ":") and key not in current:
                self.results.pop(key, None)
