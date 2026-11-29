"""Attach: hv follows another service's run (lilak_daq.RunLink, NEON.md "Control services").

hv has no run of its own. Attached to a DAQ, it takes a snapshot of every crate
when that DAQ's run starts and again when it ends, noted "run N start" / "run N
end", so the archive holds the voltages each run was taken at.

A crate read takes seconds and the leader waits at most five for its push to be
answered, so the snapshots are taken on a thread; one that fails (crate busy or
unreachable) is logged and left out, like a failed manual snapshot.
"""

import logging
import os
import threading
import time

from lilak_daq import RunLink

from . import snaplog, snapshot
from .config import DATA_DIR
from .store import load_crates

log = logging.getLogger("hv.runlink")

_run: dict = {}  # {run, started, key} while the leader's run goes


def _state() -> dict:
    return {
        "state": "running" if _run else "idle",
        "run": _run.get("run"),
        "started": _run.get("started"),
        "stopped": None,
        "linked": _run.get("key"),
    }


def _snapshot_all(note: str) -> None:
    for crate in load_crates():
        try:
            stored = snaplog.save(snapshot.take(crate), note=note)
            log.info("%s: snapshot %s/%s", note, crate.id, stored["id"])
        except Exception as err:  # noqa: BLE001 -- one crate down must not stop the rest
            log.warning("%s: no snapshot of %s: %s", note, crate.id, err)


def _on_event(event: str, payload: dict):
    global _run
    run = payload.get("run")
    if event == "start":
        _run = {"run": run, "started": payload.get("at") or time.time(), "key": payload.get("key")}
    elif event == "stop":
        run = _run.get("run", run)
        _run = {}
    else:
        return None
    note = f"run {run} {'start' if event == 'start' else 'end'} ({payload.get('from')})"
    threading.Thread(target=_snapshot_all, args=(note,), name="run-snapshot", daemon=True).start()
    return None


link = RunLink(DATA_DIR, _state, _on_event, me=os.environ.get("PORTAL_SERVICE") or "hv")


def start() -> None:
    """Catch up with a run that began while this was down (snapshots it as a start)."""
    threading.Thread(target=link.catch_up, name="run-catch-up", daemon=True).start()
