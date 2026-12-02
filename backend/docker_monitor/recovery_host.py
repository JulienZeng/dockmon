"""Read-only recovery evidence through DockMon's existing optional host mounts.

Docker's manual-stop flag is internal metadata, not an Engine API contract.
Validate identity and shape on every observation and fail closed on mismatch.
Never write Docker's data directory.
"""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
import re
from uuid import UUID


class RecoveryEvidenceError(RuntimeError):
    pass


class HostRecoveryEvidence:
    def __init__(self, hostfs=Path("/hostfs"), hostproc=Path("/host/proc")):
        self.hostfs, self.hostproc = Path(hostfs), Path(hostproc)
        self.root = None
        self.engine_id = None

    def boot_id(self):
        try:
            return str(UUID((self.hostproc / "sys/kernel/random/boot_id").read_text().strip()))
        except (OSError, ValueError) as exc:
            raise RecoveryEvidenceError("Host boot information is unavailable; mount /proc at /host/proc read-only") from exc

    def configure(self, info):
        root = info.get("DockerRootDir", "")
        if not isinstance(root, str) or not root.startswith("/") or ".." in Path(root).parts:
            raise RecoveryEvidenceError("Docker data directory could not be identified")
        try:
            base = self.hostfs.resolve(strict=True)
            candidate = (base / root.lstrip("/")).resolve(strict=True)
            if not candidate.is_relative_to(base):
                raise ValueError("Docker data path escapes the host mount")
            engine_id = (candidate / "engine-id").read_text().strip()
            if not engine_id or engine_id != info.get("ID"):
                raise ValueError("Docker engine identity does not match")
        except (OSError, ValueError) as exc:
            raise RecoveryEvidenceError("Host Docker metadata is unavailable or mismatched; mount / at /hostfs read-only") from exc
        if self.engine_id is not None and engine_id != self.engine_id:
            raise RecoveryEvidenceError("Docker engine identity changed; disable and re-enable recovery")
        self.root, self.engine_id = candidate, engine_id

    def manual_stop(self, container):
        if self.root is None or not re.fullmatch(r"[0-9a-f]{64}", container.id):
            raise RecoveryEvidenceError("Invalid Docker container identity")
        try:
            path = (self.root / "containers" / container.id / "config.v2.json").resolve(strict=True)
            if not path.is_relative_to(self.root):
                raise ValueError("Container metadata escapes the Docker data directory")
            with path.open("rb") as f:
                content = f.read(16 * 1024 * 1024 + 1)
            if len(content) > 16 * 1024 * 1024:
                raise ValueError("Container metadata exceeds the read limit")
            metadata = json.loads(content)
            if metadata.get("ID") != container.id or type(metadata.get("HasBeenManuallyStopped")) is not bool:
                raise ValueError("Unsupported Docker metadata format")
            state = metadata["State"]
            if type(state.get("Running")) is not bool or state["Running"] != (container.status in ("running", "paused")):
                raise ValueError("Container state changed during observation")
            started = datetime.fromisoformat(state["StartedAt"].replace("Z", "+00:00")).timestamp()
            # Docker's zero timestamp represents a container that never started.
            if container.started > 0 and abs(started - container.started) > .001:
                raise ValueError("Container was restarted during observation")
            return metadata["HasBeenManuallyStopped"]
        except (OSError, ValueError, KeyError, TypeError, OverflowError) as exc:
            raise RecoveryEvidenceError(f"Docker recovery evidence is unavailable or inconsistent for {container.name}") from exc
