"""Watch work that was NOT started from Token Orchestrator, read-only:

  * Claude Code sessions (desktop app, CLI, IDE): their transcripts under
    ~/.claude/projects/<folder>/<session>.jsonl are tailed live.
  * offload.ps1 runs started elsewhere (for example by a Claude Code session following the
    offload protocol): noticed from the session's own tool call, from PLAN.log.md growing,
    or from the process list, and their PLAN.log.md is tailed.

Nothing here writes to those files or controls those processes. Standard library only.
"""
from __future__ import annotations

import collections
import json
import os
import re
import subprocess
import threading
import time
from datetime import datetime
from pathlib import Path

PROJECTS_DIR = Path.home() / ".claude" / "projects"
NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
FIRST_READ = 600_000          # bytes read from the end of a transcript when it is first seen
OFFLOAD_CMD = re.compile(r"offload\.ps1", re.I)
PROJECT_ARG = re.compile(r"""-Project\s+(?:"([^"]+)"|'([^']+)'|(\S+))""", re.I)


def iso_ts(s: str | None) -> float:
    if not s:
        return time.time()
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return time.time()


def short(s, n=240) -> str:
    s = " ".join(str(s or "").split())
    return s if len(s) <= n else s[: n - 1] + "…"


def tool_target(name: str, inp: dict) -> tuple[str, str]:
    """(path, op) a tool call works on, if any; op is read / write / search."""
    if not isinstance(inp, dict):
        return "", ""
    op = {"Read": "read", "Edit": "write", "Write": "write", "MultiEdit": "write", "NotebookEdit": "write",
          "Grep": "search", "Glob": "search", "LS": "search"}.get(name, "")
    path = inp.get("file_path") or inp.get("notebook_path") or inp.get("path") or ""
    return (path, op) if op and path else ("", "")


def tool_arg(name: str, inp: dict) -> str:
    if not isinstance(inp, dict):
        return ""
    for k in ("file_path", "command", "pattern", "path", "url", "query", "description", "prompt"):
        if inp.get(k):
            return short(inp[k], 140)
    return short(json.dumps(inp)[:140], 140) if inp else ""


class Session:
    def __init__(self, sid: str, path: Path) -> None:
        self.id, self.path = sid, path
        self.offset, self.buf = 0, b""
        self.project = ""            # cwd of the session
        self.name = ""               # title shown in the desktop app (custom-title)
        self.last_prompt = ""
        self.entry = ""              # claude-desktop, cli, sdk-cli, ...
        self.model = ""
        self.state = "idle"          # working | idle
        self.tool = ""               # tool running right now
        self.pending: dict[str, str] = {}
        self.offload_calls: dict[str, str] = {}   # tool id -> project of an offload.ps1 call
        self.last_t = 0.0
        self.recent: collections.deque = collections.deque(maxlen=60)
        self.shown = False           # currently listed in the app

    def title(self) -> str:
        return self.name or short(self.last_prompt, 60) or self.id[:8]

    def snap(self, recent: bool = False) -> dict:
        d = {"id": self.id, "name": self.title(), "project": self.project, "entry": self.entry, "model": self.model,
             "state": self.state, "tool": self.tool, "last_t": self.last_t}
        if recent:
            d["recent"] = list(self.recent)
        return d


class OutsideWatcher(threading.Thread):
    daemon = True

    def __init__(self, emit, *, is_app_session, app_offload_project, known_projects, idle_minutes: float = 20) -> None:
        """emit(type, **data) sends a live event; is_app_session(sid) -> bool skips runs this app started;
        app_offload_project() -> paths of the offload runs the app itself is doing ("" entries are ignored);
        known_projects() -> folders to watch for PLAN.log.md."""
        super().__init__(name="outside")
        self.emit = emit
        self.is_app_session = is_app_session
        self.app_offload_project = app_offload_project
        self.known_projects = known_projects
        self.idle_s = idle_minutes * 60
        self.lock = threading.Lock()
        self.sessions: dict[str, Session] = {}
        self.offloads: dict[str, dict] = {}     # project path (lower) -> run info
        self.enabled = True
        self._last_scan = 0.0
        self._last_proc = 0.0
        self._proc_hits: dict[str, int] = {}

    # ------------------------------------------------------------ public
    def visible(self, s: Session) -> bool:
        age = time.time() - s.last_t
        return bool(s.project) and not self.is_app_session(s.id) and (
            age < self.idle_s or (s.state == "working" and age < 3 * self.idle_s))

    def app_projects(self) -> set[str]:
        return {p.lower().rstrip("\\/") for p in self.app_offload_project() if p}

    def snapshot(self) -> dict:
        with self.lock:
            return {"enabled": self.enabled,
                    "sessions": [s.snap(recent=True) for s in sorted(self.sessions.values(), key=lambda s: -s.last_t) if s.shown],
                    "offloads": [dict(o, lines=list(o["lines"])) for o in self.offloads.values()]}

    # ------------------------------------------------------------ loop
    def run(self) -> None:
        while True:
            try:
                if self.enabled:
                    now = time.time()
                    if now - self._last_scan > 4:
                        self._last_scan = now
                        self.scan_dirs()
                    self.tail_sessions()
                    self.watch_offloads()
            except Exception as e:  # never die; report once in a while
                print("outside watcher:", type(e).__name__, e, flush=True)
            time.sleep(1.0)

    # ------------------------------------------------------------ claude code sessions
    def scan_dirs(self) -> None:
        if not PROJECTS_DIR.is_dir():
            return
        cutoff = time.time() - self.idle_s
        seen = set()
        for d in os.scandir(PROJECTS_DIR):
            if not d.is_dir():
                continue
            try:
                entries = list(os.scandir(d.path))
            except OSError:
                continue
            for f in entries:
                if not f.name.endswith(".jsonl"):
                    continue
                try:
                    st = f.stat()
                except OSError:
                    continue
                if st.st_mtime < cutoff:
                    continue
                sid = f.name[:-6]
                seen.add(sid)
                if sid not in self.sessions and not self.is_app_session(sid):
                    self.open_session(sid, Path(f.path), st.st_size)
        # stop tracking files that went quiet; hide sessions whose conversation went quiet
        for sid in list(self.sessions):
            s = self.sessions[sid]
            if sid not in seen or not self.visible(s):
                if s.shown:
                    s.shown = False
                    self.emit("ext_gone", sid=sid)
                if sid not in seen or self.is_app_session(sid):
                    with self.lock:
                        self.sessions.pop(sid, None)

    def open_session(self, sid: str, path: Path, size: int) -> None:
        s = Session(sid, path)
        start = max(0, size - FIRST_READ)
        try:
            with open(path, "rb") as fh:
                fh.seek(start)
                data = fh.read(size - start)
        except OSError:
            return
        if start:
            data = data[data.find(b"\n") + 1:]      # begin at a whole line
        s.offset = size
        for line in data.split(b"\n"):
            self.parse(s, line, quiet=True)
        if s.state == "working" and time.time() - s.last_t > 600 and not s.pending:
            s.state = "idle"                        # a turn that was cut off long ago
        with self.lock:
            self.sessions[sid] = s
        if self.visible(s):
            s.shown = True
            self.emit("ext_session", **s.snap(recent=True), new=True)

    def tail_sessions(self) -> None:
        for s in list(self.sessions.values()):
            try:
                size = s.path.stat().st_size
            except OSError:
                continue
            if size < s.offset:      # rewritten: start over
                s.offset, s.buf = 0, b""
            if size == s.offset:
                continue
            try:
                with open(s.path, "rb") as fh:
                    fh.seek(s.offset)
                    data = fh.read(min(size - s.offset, 4_000_000))
            except OSError:
                continue
            s.offset += len(data)
            data = s.buf + data
            lines = data.split(b"\n")
            s.buf = lines.pop()      # keep a half-written last line for next time
            before = (s.state, s.tool, s.name)
            was_shown = s.shown
            for line in lines:
                self.parse(s, line, quiet=not was_shown)
            if not was_shown and self.visible(s):          # a quiet session woke up
                s.shown = True
                self.emit("ext_session", **s.snap(recent=True), new=True)
            elif was_shown and (s.state, s.tool, s.name) != before:
                self.emit("ext_session", **s.snap())

    def parse(self, s: Session, raw: bytes, quiet: bool) -> None:
        raw = raw.strip()
        if not raw:
            return
        try:
            d = json.loads(raw)
        except ValueError:
            return
        t = d.get("type")
        if t == "custom-title" and d.get("customTitle"):
            s.name = short(d["customTitle"], 80)
            return
        if t == "last-prompt" and d.get("lastPrompt"):
            s.last_prompt = short(d["lastPrompt"], 200)
            return
        if t not in ("user", "assistant"):
            return
        s.project = d.get("cwd") or s.project
        s.entry = d.get("entrypoint") or s.entry
        ts = iso_ts(d.get("timestamp"))
        s.last_t = max(s.last_t, ts)
        sub = bool(d.get("isSidechain"))
        msg = d.get("message") or {}
        content = msg.get("content")
        acts = []
        if t == "user":
            if isinstance(content, str):
                content = [{"type": "text", "text": content}]
            for c in content or []:
                if not isinstance(c, dict):
                    continue
                if c.get("type") == "tool_result":
                    name = s.pending.pop(c.get("tool_use_id"), "")
                    off_proj = s.offload_calls.pop(c.get("tool_use_id"), None)
                    txt = c.get("content")
                    if isinstance(txt, list):
                        txt = " ".join(x.get("text", "") for x in txt if isinstance(x, dict))
                    acts.append({"kind": "result", "name": name, "err": bool(c.get("is_error")), "text": short(txt, 200)})
                    if off_proj is not None and not quiet and "background" not in str(txt).lower():
                        self.offload_finished(off_proj or s.project)
                elif c.get("type") == "text":
                    txt = (c.get("text") or "").strip()
                    if not txt or txt.startswith("<") or sub:
                        continue   # app messages, hook output, reminders, subagent briefs
                    s.last_prompt = short(txt, 200)
                    acts.append({"kind": "user", "text": short(txt, 400)})
            if not sub:
                s.state = "working"
        else:
            s.model = msg.get("model") or s.model
            for c in content or []:
                if not isinstance(c, dict):
                    continue
                ct = c.get("type")
                if ct == "text" and (c.get("text") or "").strip():
                    acts.append({"kind": "text", "text": short(c["text"], 400)})
                elif ct == "tool_use":
                    name, inp = c.get("name") or "tool", c.get("input") or {}
                    s.pending[c.get("id")] = name
                    path, op = tool_target(name, inp)
                    a = {"kind": "tool", "name": name, "text": tool_arg(name, inp), "path": path, "op": op}
                    cmd = inp.get("command") if isinstance(inp, dict) else None
                    if isinstance(cmd, str) and OFFLOAD_CMD.search(cmd):
                        m = PROJECT_ARG.search(cmd)
                        a["offload"] = next((g for g in m.groups() if g), "") if m else (d.get("cwd") or "")
                        s.offload_calls[c.get("id")] = a["offload"]
                    acts.append(a)
            if not sub:
                if msg.get("stop_reason") == "end_turn" and not s.pending:
                    s.state = "idle"
                else:
                    s.state = "working"
        tools_now = [a for a in acts if a["kind"] == "tool"]
        if tools_now and not sub:
            s.tool = f"{tools_now[-1]['name']} {tools_now[-1]['text']}".strip()[:120]
        elif s.state == "idle" or not s.pending:
            s.tool = ""
        for a in acts:
            a.update(at=ts, sub=sub)
            s.recent.append(a)
            if not quiet:
                self.emit("ext_activity", sid=s.id, project=s.project, **a)
                if a.get("offload") is not None:
                    self.offload_seen(a["offload"] or s.project, via=f"session {s.title()}", sid=s.id)

    # ------------------------------------------------------------ offload runs
    def offload_seen(self, project: str, via: str, sid: str = "") -> None:
        key = str(project).lower().rstrip("\\/")
        if not key or key in self.app_projects():
            return
        with self.lock:
            run = self.offloads.get(key)
            if run and run["state"] == "running":
                return
            log = Path(project) / "PLAN.log.md"
            self.offloads[key] = run = {"project": str(project), "name": Path(project).name, "state": "running",
                                        "started": time.time(), "last_t": time.time(), "via": via, "sid": sid,
                                        "phase": "starting", "lines": collections.deque(maxlen=80),
                                        "_log": str(log), "_off": 0}
        self.emit("ext_offload", **{k: v for k, v in run.items() if not k.startswith("_") and k != "lines"})

    def offload_finished(self, project: str) -> None:
        key = str(project).lower().rstrip("\\/")
        run = self.offloads.get(key)
        if run and run["state"] == "running":
            self._last_proc = 0      # tail the last log lines first, then mark it done
            run["_end"] = True

    def watch_offloads(self) -> None:
        now = time.time()
        # a PLAN.log.md that starts over ("# offload log ...") in a known project = a run started elsewhere
        for proj in self.known_projects() + list({s.project for s in self.sessions.values() if s.project}):
            log = Path(proj) / "PLAN.log.md"
            try:
                st = log.stat()
            except OSError:
                continue
            key = str(proj).lower().rstrip("\\/")
            if now - st.st_mtime < 8 and key not in self.offloads and \
                    key not in self.app_projects():
                try:
                    head = log.read_text(encoding="utf-8", errors="replace")[:200]
                except OSError:
                    head = ""
                if head.startswith("# offload log") and st.st_size < 20000:
                    self.offload_seen(proj, via="log")
        for key, run in list(self.offloads.items()):
            if run["state"] != "running":
                if now - run["last_t"] > 120:      # keep a finished run on screen for a while
                    with self.lock:
                        self.offloads.pop(key, None)
                    self.emit("ext_offload_gone", project=run["project"])
                continue
            log = Path(run["_log"])
            try:
                st = log.stat()
                if st.st_size < run["_off"]:
                    run["_off"] = 0
                if st.st_size > run["_off"]:
                    with open(log, "rb") as fh:
                        fh.seek(run["_off"])
                        data = fh.read(st.st_size - run["_off"])
                    run["_off"] = st.st_size
                    run["last_t"] = now
                    for line in data.decode("utf-8", "replace").splitlines():
                        line = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\[[0-9;]*m", "", line).rstrip()   # terminal colour codes
                        if not line.strip():
                            continue
                        if line.startswith("## "):
                            run["phase"] = line[3:].split("(")[0].strip()
                        elif line.startswith("### check:"):
                            run["phase"] = "check " + ("PASS" if "(exit 0)" in line else "FAIL")
                        run["lines"].append(line[:400])
                        self.emit("ext_offload_line", project=run["project"], text=line[:400], phase=run["phase"])
            except OSError:
                pass
            if run.pop("_end", False):
                run["state"], run["last_t"] = "done", now
                self.emit("ext_offload", **{k: v for k, v in run.items() if not k.startswith("_") and k != "lines"})
                continue
            # is the offload.ps1 process still alive? (checked every 6 s, only while a run is shown)
            if now - self._last_proc > 6:
                self._last_proc = now
                alive = self.offload_processes()
                if alive is not None:
                    for k2, r2 in self.offloads.items():
                        if r2["state"] != "running":
                            continue
                        if any(k2 in c or "-project" not in c for c in alive):  # no -Project: runs in its cwd
                            self._proc_hits[k2] = 0
                        else:
                            self._proc_hits[k2] = self._proc_hits.get(k2, 0) + 1
                            if self._proc_hits[k2] >= 2 and now - r2["started"] > 10:   # gone twice in a row
                                r2["state"], r2["last_t"] = "done", now
                                self.emit("ext_offload", **{k: v for k, v in r2.items() if not k.startswith("_") and k != "lines"})

    @staticmethod
    def offload_processes() -> list[str] | None:
        """Lower-cased command lines of running offload.ps1 processes (None if it can't tell)."""
        if os.name != "nt":
            try:
                out = subprocess.run(["ps", "-eo", "args"], capture_output=True, text=True, timeout=10).stdout
            except Exception:
                return None
            return [l.lower() for l in out.splitlines() if OFFLOAD_CMD.search(l)]
        ps = ("Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' or Name='pwsh.exe'\" | "
              "Where-Object { $_.CommandLine -match 'offload\\.ps1' } | ForEach-Object { $_.CommandLine }")
        try:
            r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps], capture_output=True,
                               text=True, encoding="utf-8", errors="replace", timeout=20, creationflags=NO_WINDOW)
        except Exception:
            return None
        if r.returncode != 0:
            return None
        lines = [l.strip().lower() for l in r.stdout.splitlines() if l.strip()]
        # resolve relative / quoted -Project values to compare with our keys
        out = []
        for l in lines:
            m = PROJECT_ARG.search(l)
            p = next((g for g in m.groups() if g), "") if m else ""
            out.append((l + " " + p.lower().rstrip("\\/")) if p else l)
        return out
