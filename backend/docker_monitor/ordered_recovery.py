"""Opt-in, local-host recovery. Docker remains the only container lifecycle API.

This controller never creates containers or rewrites their restart policies.
It owns automatic starts on one configured host; explicit Docker operations
remain immediate. See docs/ordered-recovery.md for the event-loss boundary.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import datetime
import fcntl
import json
import logging
from pathlib import Path
import sqlite3
import time

from pydantic import BaseModel, ConfigDict, Field

logger = logging.getLogger(__name__)
PREFIX = "dockmon.recovery."


class Rule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1, max_length=255)
    order: int = Field(500, ge=0, le=100000)
    after: list[str] = Field(default_factory=list, max_length=100)
    timeout: float = Field(120, ge=1, le=3600)
    settle: float = Field(3, ge=0, le=300)


class RecoveryConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host_url: str = "unix:///var/run/docker.sock"
    boot_id_path: str = "/host/boot_id"
    shutdown_marker: str = "/app/data/recovery-shutdown"
    default_order: int = Field(500, ge=0, le=100000)
    max_attempts: int = Field(3, ge=1, le=20)
    retry_delay: float = Field(15, ge=1, le=300)
    event_grace: float = Field(2, ge=1, le=30)
    rules: list[Rule] = Field(default_factory=list, max_length=1000)
    exclude: list[str] = Field(default_factory=lambda: ["dockmon"])


@dataclass
class ContainerView:
    id: str
    name: str
    status: str
    policy: str = "no"
    labels: dict = field(default_factory=dict)
    health: str | None = None
    started: float = 0
    auto_remove: bool = False
    stop_signal: str = "15"

    @classmethod
    def from_attrs(cls, attrs):
        state = attrs["State"]
        started = state.get("StartedAt", "")
        try:
            started = datetime.fromisoformat(started.replace("Z", "+00:00")).timestamp()
        except (ValueError, OverflowError):
            started = 0
        host = attrs.get("HostConfig", {})
        return cls(attrs["Id"], attrs["Name"].lstrip("/"), state["Status"],
                   host.get("RestartPolicy", {}).get("Name") or "no",
                   attrs.get("Config", {}).get("Labels") or {},
                   state.get("Health", {}).get("Status"), started,
                   host.get("AutoRemove", False), attrs.get("Config", {}).get("StopSignal") or "15")


class RecoveryStore:
    """One FULL-synchronous SQLite transaction per observation batch."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = open(str(path) + ".lock", "a")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            self.lock.close()
            raise RuntimeError("Another ordered recovery controller holds this state file")
        self.db = sqlite3.connect(path)
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS recovery (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)")

    def load(self):
        row = self.db.execute("SELECT payload FROM recovery WHERE id=1").fetchone()
        return json.loads(row[0]) if row else {"boot": "", "cursor": 0, "containers": {}}

    def save(self, data):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO recovery VALUES (1, ?)", (json.dumps(data),))

    def close(self):
        self.db.close()
        self.lock.close()


class DockerRecoveryAdapter:
    def __init__(self, client):
        self.client = client

    async def snapshot(self):
        def fetch():
            self.current_time = datetime.fromisoformat(
                self.client.info()["SystemTime"].replace("Z", "+00:00")).timestamp()
            return [ContainerView.from_attrs(c.attrs) for c in self.client.containers.list(all=True)]
        return await asyncio.to_thread(fetch)

    async def events(self, since, until):
        # A bounded replay also recovers events produced while DockMon was down.
        # Include all event types so buffer saturation is not hidden by filters.
        def fetch():
            return list(self.client.events(since=since, until=until, decode=True))
        return await asyncio.to_thread(fetch)

    async def inspect(self, container_id):
        return await asyncio.to_thread(lambda: ContainerView.from_attrs(
            self.client.containers.get(container_id).attrs))

    async def start(self, container_id):
        await asyncio.to_thread(lambda: self.client.containers.get(container_id).start())


class OrderedRecovery:
    def __init__(self, config: RecoveryConfig, store: RecoveryStore, adapter,
                 boot_id: str, clock=time.time):
        self.config, self.store, self.adapter = config, store, adapter
        self.clock = clock
        self.data = store.load()
        self.new_boot = self.data["boot"] != boot_id
        if self.new_boot:
            self.data["boot"] = boot_id
            self.data["cursor"] = int(clock())
            # Retry budgets are per boot; manual-stop intent survives reboot.
            for row in self.data["containers"].values():
                row.update(attempts=0, next_attempt=0, error="", event_ns=0,
                           automatic_start_pending=False, quiet_until=0)
        self.boot_id = boot_id
        active = self.data.get("active") if not self.new_boot else None
        self.active: tuple[str, float] | None = tuple(active) if active else None
        self.rows: list[dict] = []
        self.error = ""
        self.frozen = False
        self.task = None
        self._lock = asyncio.Lock()
        self._first_observation = True

    def _persist(self):
        self.data["active"] = self.active
        self.store.save(self.data)

    def rule(self, c):
        rule = next((r for r in self.config.rules if r.name == c.name), None)
        rule = rule or Rule(name=c.name, order=self.config.default_order)
        values = rule.model_dump()
        for key in ("order", "timeout", "settle"):
            if PREFIX + key in c.labels:
                values[key] = c.labels[PREFIX + key]
        if PREFIX + "after" in c.labels:
            values["after"] = [x.strip() for x in c.labels[PREFIX + "after"].split(",") if x.strip()]
        return Rule.model_validate(values)

    def excluded(self, c):
        return (c.name in self.config.exclude or c.name.startswith("dockmon-")
                or "-dockmon-backup-" in c.name or c.auto_remove
                or c.labels.get(PREFIX + "enabled", "true").lower() == "false"
                or "com.docker.swarm.service.name" in c.labels)

    def _row(self, c):
        return self.data["containers"].setdefault(c.id, {
            "name": c.name, "wanted": c.status == "running", "attempts": 0,
            "next_attempt": 0, "error": "", "event_ns": 0, "quiet_until": 0,
            "observed_status": c.status})

    def _events(self, events, current, now):
        states = self.data["containers"]
        for event in sorted(events, key=lambda e: e.get("timeNano", e.get("time", 0) * 10**9)):
            cid = event.get("id") or event.get("Actor", {}).get("ID")
            if cid not in states:
                if cid not in current:
                    continue
                self._row(current[cid])
            row = states[cid]
            ns = event.get("timeNano", event.get("time", 0) * 10**9)
            if ns <= row["event_ns"]:
                continue
            row["event_ns"] = ns
            action = event.get("Action", event.get("status"))
            if action == "destroy":
                states.pop(cid, None)
            elif action in ("stop", "kill"):
                # A kill event represents an explicit Docker API signal, not OOM.
                # Non-terminating signals must not disable supervision.
                signal = event.get("Actor", {}).get("Attributes", {}).get("signal", "")
                stop_signal = current[cid].stop_signal if cid in current else "15"
                if action == "stop" or str(signal) in ("9", "15", "SIGKILL", "SIGTERM", stop_signal):
                    row.update(wanted=False, error="Manually stopped")
                row["quiet_until"] = now + self.config.event_grace
            elif action == "start":
                # Our own starts do not reset the retry budget until stable.
                own_start = row.pop("automatic_start_pending", False)
                row.update(wanted=True, error="", quiet_until=now + self.config.event_grace)
                if not own_start:
                    row.update(attempts=0, next_attempt=0)
            elif action == "die":
                row["quiet_until"] = now + self.config.event_grace

    def _ready(self, c, rule, now):
        return (c.status == "running" and now - c.started >= rule.settle
                and c.health in (None, "healthy"))

    async def tick(self):
        async with self._lock:
            now = self.clock()
            marker = Path(self.config.shutdown_marker)
            self.frozen = marker.exists() and marker.read_text().strip() == self.boot_id
            if self.frozen:
                ack = marker.with_name(marker.name + ".ack")
                if not ack.exists() or ack.read_text().strip() != self.boot_id:
                    ack.write_text(self.boot_id)
                return
            # Capture cutoff before snapshot: subsequent lifecycle events are
            # replayed next tick. Never infer a manual stop from an exit code.
            current = {c.id: c for c in await self.adapter.snapshot()}
            now = getattr(self.adapter, "current_time", now)
            cutoff = int(now)
            if self._first_observation and self.new_boot:
                self.data["cursor"] = cutoff
            since = max(0, self.data["cursor"] - 1)
            events = await self.adapter.events(since, cutoff)
            states = self.data["containers"]
            for c in current.values():
                self._row(c)
            self._events(events, current, now)
            # A removal can race the list/inspect snapshot. Do not resurrect a
            # row removed by a newer destroy event from the same observation.
            current = {cid: c for cid, c in current.items() if cid in states}
            if len(events) >= 256:
                # Docker only retains a finite history. Ambiguity must not
                # resurrect containers that may have been manually stopped.
                self.error = "Docker event replay reached its limit; stopped containers require a manual start"
                for cid, c in current.items():
                    if c.status != "running":
                        states[cid].update(wanted=False, error="Event history incomplete; manual start required")
            self.data["cursor"] = cutoff
            for cid in list(states):
                if cid not in current:
                    states.pop(cid)
            # Running containers discovered after compose up are adopted without
            # changing Compose files. Newly created/stopped containers stay idle.
            for cid, c in current.items():
                row = states[cid]
                previous_status = row.get("observed_status")
                row["name"] = c.name
                if (c.status == "exited" and previous_status != "exited"
                        and not (self._first_observation and self.new_boot)):
                    row["quiet_until"] = max(row["quiet_until"], now + self.config.event_grace + 1)
                row["observed_status"] = c.status
                if c.status == "running" and now >= row["quiet_until"]:
                    if now - c.started >= 60 and c.health in (None, "healthy"):
                        row.update(attempts=0, error="")
                if (self._first_observation and not self.new_boot and c.status == "exited"
                        and previous_status != "exited" and row["wanted"]):
                    # If DockMon missed the stop entirely, an old running record
                    # is insufficient evidence to override a user's command.
                    finished_events = any(
                        (e.get("id") or e.get("Actor", {}).get("ID")) == cid
                        and e.get("Action", e.get("status")) == "die" for e in events)
                    if not finished_events:
                        row.update(wanted=False, error="Unobserved exit while controller was offline; manual start required")
            self._first_observation = False
            self._persist()

            rules, errors = {}, {}
            for cid, c in current.items():
                try:
                    rules[cid] = self.rule(c)
                except ValueError as exc:
                    errors[cid] = "Invalid recovery labels: " + str(exc)
            if self.active:
                cid, deadline = self.active
                c, row = current.get(cid), states.get(cid)
                if not c or not row or not row["wanted"] or cid not in rules:
                    self.active = None
                elif self._ready(c, rules[cid], now):
                    self.active = None
                elif c.status != "running" or now >= deadline:
                    row.update(error="Exited or readiness timed out", next_attempt=now + self.config.retry_delay)
                    self.active = None
                else:
                    self._render(current, rules, errors, now)
                    self._persist()
                    return

            names = {c.name: c for c in current.values()}
            for cid in sorted(rules, key=lambda k: (rules[k].order, current[k].name)):
                c, row, rule = current[cid], states[cid], rules[cid]
                if self.excluded(c) or c.policy != "no" or not row["wanted"]:
                    continue
                if c.status not in ("exited", "created") or now < max(row["next_attempt"], row["quiet_until"]):
                    continue
                if row["attempts"] >= self.config.max_attempts:
                    continue
                blockers = [name for name in rule.after if name not in names
                            or names[name].id not in rules
                            or not self._ready(names[name], rules[names[name].id], now)]
                if blockers:
                    errors[cid] = "Waiting for: " + ", ".join(blockers)
                    continue
                # Re-inspect immediately before starting. A concurrent deletion
                # or recreation never causes us to start a different container.
                try:
                    fresh = await self.adapter.inspect(cid)
                    if fresh.status not in ("exited", "created") or fresh.policy != "no":
                        continue
                    row["attempts"] += 1
                    row["error"] = ""
                    self.active = (cid, now + rule.timeout)
                    row["automatic_start_pending"] = True
                    self._persist()
                    await self.adapter.start(cid)
                    logger.info("Ordered recovery started %s (order=%s, attempt=%s)", c.name, rule.order, row["attempts"])
                except Exception as exc:
                    self.active = None
                    row["automatic_start_pending"] = False
                    row.update(error=str(exc), next_attempt=now + self.config.retry_delay)
                    logger.warning("Ordered recovery could not start %s: %s", c.name, exc)
                # At most one automatic start per tick, including failures.
                break
            self._render(current, rules, errors, now)
            self._persist()

    def _render(self, current, rules, errors, now):
        self.rows = []
        for cid, c in sorted(current.items(), key=lambda pair: (rules[pair[0]].order if pair[0] in rules else 500, pair[1].name)):
            row = self.data["containers"][cid]
            reason = errors.get(cid, row["error"])
            if self.excluded(c):
                reason = "Excluded"
            elif c.policy != "no":
                reason = "Native restart policy; outside ordered recovery"
            elif not row["wanted"] and not reason:
                reason = "Not previously running; start manually to adopt"
            elif row["attempts"] >= self.config.max_attempts and c.status != "running":
                reason = "Retry limit reached: " + reason
            self.rows.append({"id": cid[:12], "name": c.name, "status": c.status,
                "order": rules[cid].order if cid in rules else None,
                "after": rules[cid].after if cid in rules else [], "wanted": row["wanted"],
                "attempts": row["attempts"], "reason": reason,
                "active": bool(self.active and self.active[0] == cid)})

    async def run(self):
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                # Fail closed: an unavailable Docker API/state disk must not
                # fall back to the upstream parallel restarter.
                self.error = str(exc)
                logger.exception("Ordered recovery paused after an observation failure")
            await asyncio.sleep(1)


class RecoveryService:
    """DockMon lifecycle integration; no behavior change without explicit opt-in."""

    def __init__(self, monitor, config_path):
        self.monitor, self.config_path = monitor, config_path
        self.host_id = None
        self.controller = None

    async def start(self):
        if not self.config_path:
            return
        config = RecoveryConfig.model_validate_json(Path(self.config_path).read_text())
        if not config.host_url.startswith("unix://"):
            raise ValueError("Ordered recovery currently requires the local Unix Docker socket")
        matches = [hid for hid, host in self.monitor.hosts.items() if host.url == config.host_url]
        if len(matches) != 1 or matches[0] not in self.monitor.clients:
            raise ValueError("Configure exactly one matching local Docker host before enabling ordered recovery")
        boot = Path(config.boot_id_path).read_text().strip()
        if not boot:
            raise ValueError("Host boot ID is empty")
        from config.paths import DATA_DIR
        self.host_id = matches[0]
        store = RecoveryStore(Path(DATA_DIR) / "ordered-recovery.db")
        self.controller = OrderedRecovery(config, store,
            DockerRecoveryAdapter(self.monitor.clients[self.host_id]), boot)
        self.controller.task = asyncio.create_task(self.controller.run())

    def owns_host(self, host_id):
        return self.host_id is not None and self.host_id == host_id

    def is_recovering(self, host_id):
        if not self.owns_host(host_id):
            return False
        ctl = self.controller
        return bool(ctl.active or ctl.frozen or not ctl.rows or any(
            r["wanted"] and r["status"] in ("exited", "created")
            and r["reason"] not in ("Excluded", "Native restart policy; outside ordered recovery")
            for r in ctl.rows))

    async def manual_stop(self, host_id, short_id):
        if not self.owns_host(host_id):
            return
        async with self.controller._lock:
            for cid, row in self.controller.data["containers"].items():
                if cid.startswith(short_id):
                    row.update(wanted=False, error="Manually stopped")
            self.controller.store.save(self.controller.data)

    async def close(self):
        if self.controller:
            self.controller.task.cancel()
            try:
                await self.controller.task
            except asyncio.CancelledError:
                pass
            self.controller.store.close()

    def status(self, host_id):
        if not self.owns_host(host_id):
            return {"enabled": False, "rows": [], "error": "", "frozen": False}
        return {"enabled": True, "rows": self.controller.rows,
                "error": self.controller.error, "frozen": self.controller.frozen}
