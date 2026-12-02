"""Preserve running intent during orderly system/Docker shutdown (Linux)."""
import fcntl
import os
from pathlib import Path
import sys
import time


def freeze(directory, boot_id, timeout=15):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    marker = directory / 'recovery-shutdown'
    ack = directory / 'recovery-shutdown.ack'
    ack.unlink(missing_ok=True)
    temporary = marker.with_suffix('.tmp')
    with temporary.open('w') as f:
        f.write(boot_id)
        f.flush()
        os.fsync(f.fileno())
    temporary.replace(marker)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if ack.exists() and ack.read_text().strip() == boot_id:
            return
        # A stopped controller cannot overwrite the preserved state.
        with (directory / 'ordered-recovery.db.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return
            except BlockingIOError:
                pass
        time.sleep(.1)
    raise TimeoutError('DockMon did not acknowledge shutdown freeze; inspect its logs')


def thaw(directory):
    for name in ('recovery-shutdown', 'recovery-shutdown.ack'):
        (Path(directory) / name).unlink(missing_ok=True)


if __name__ == '__main__':
    command, directory = sys.argv[1:]
    if command == 'freeze':
        freeze(directory, Path('/proc/sys/kernel/random/boot_id').read_text().strip())
    elif command == 'thaw':
        thaw(directory)
    else:
        raise SystemExit('Expected freeze or thaw')
