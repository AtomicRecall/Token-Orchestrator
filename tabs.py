"""Project tabs: every tab has its own run state inside the one server.

The request being handled (and every thread it starts) knows which tab it belongs to through a context variable.
server.py's TH, BUS, BRAIN and OCSERVE are proxies that resolve to that tab's objects, so the pipeline code reads
the same whether one project is open or several."""
from __future__ import annotations

import contextvars
import json
import threading
from pathlib import Path

MAX_TABS = 4   # each tab keeps one event stream open; a browser allows 6 connections to one server
SEQ_STEP = 10 ** 9   # tab n numbers its events from n * SEQ_STEP, so thread ids never collide in the savings ledger

CURRENT: contextvars.ContextVar = contextvars.ContextVar("tab", default=None)
TABS: dict[int, "Tab"] = {}


class Tab:
    def __init__(self, tab_id: int, state_dir: Path, project: str = "") -> None:
        self.id = tab_id
        self.dir = state_dir if tab_id == 1 else state_dir / "tabs" / str(tab_id)   # tab 1 keeps the old files
        self.dir.mkdir(parents=True, exist_ok=True)
        self.project = project          # what tabs.json remembers
        self.history_path = self.dir / "cloud_history.json"
        self.ctx_path = self.dir / "context_state.json"   # briefing already given, recaps, size of the conversation
        self.handover_path = self.dir / "handover.md"     # what a model that takes over is given (see fallback.py)
        self.notes_path = self.dir / "handover_notes.md"  # what the old model wrote with its last credits
        self.bus = self.th = self.brain = self.ocserve = None


def current() -> Tab:
    return CURRENT.get() or TABS[min(TABS)]


def use(tab_id) -> Tab | None:
    """Make this tab the current one (for the calling thread). None when there is no such tab."""
    try:
        t = TABS.get(int(tab_id))
    except (TypeError, ValueError):
        return None
    if t:
        CURRENT.set(t)
    return t


def run_in(tab: Tab, fn, *args, **kwargs):
    def call():
        CURRENT.set(tab)
        return fn(*args, **kwargs)
    return contextvars.copy_context().run(call)


def bound(fn):
    """fn, run for the current tab even when another module's thread calls it back."""
    tab = current()
    return lambda *a, **k: run_in(tab, fn, *a, **k)


def spawn(target, *args, name: str | None = None) -> threading.Thread:
    """A daemon thread that stays on the current tab (a plain thread would not). Not started yet."""
    return threading.Thread(target=bound(target), args=args, daemon=True, name=name)


class Proxy:
    """Stands for one attribute of the current tab."""

    def __init__(self, attr: str) -> None:
        object.__setattr__(self, "_attr", attr)

    def __getattr__(self, name):
        return getattr(getattr(current(), self._attr), name)

    def __setattr__(self, name, value) -> None:
        setattr(getattr(current(), self._attr), name, value)


def load_list(state_dir: Path) -> list[dict]:
    try:
        rows = json.loads((state_dir / "tabs.json").read_text(encoding="utf-8"))["tabs"]
        rows = [{"id": int(r["id"]), "project": str(r.get("project") or "")} for r in rows]
    except (OSError, ValueError, KeyError, TypeError):
        rows = []
    return rows[:MAX_TABS] or [{"id": 1, "project": ""}]


def save_list(state_dir: Path) -> None:
    rows = [{"id": t.id, "project": (t.th.project if t.th else t.project) or ""} for t in list(TABS.values())]
    try:
        (state_dir / "tabs.json").write_text(json.dumps({"tabs": rows}, indent=2), encoding="utf-8")
    except OSError:
        pass
