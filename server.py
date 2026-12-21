"""Token Orchestrator: a live front end for the plan -> code pipeline.

You type a prompt. The planner writes PLAN.md: by default Claude (headless Claude Code
CLI), or any OpenAI-compatible cloud model (see cloud_planner.py, chosen in Settings).
When the planner ends a reply with `HANDOFF: offload`, this server runs offload.ps1,
which hands the plan to the local model (Inkling in Atomic Chat). The offload
summary goes back to the planner for review. Every step is streamed to the browser
as server-sent events. Planner events keep their historical names (claude_*) whichever
planner is active.

Python 3.12 standard library only. Run:  python server.py
"""
from __future__ import annotations

import atexit
import collections
import hashlib
import html
import json
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cloud_planner as cp
import local_llm as ll
import live_coder
import outside
import uploads as up

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
STATE_DIR = ROOT / "state"
CONFIG_PATH = ROOT / "config.json"
SECRETS_PATH = STATE_DIR / "secrets.json"   # API keys typed in Settings (local only)
HISTORY_PATH = STATE_DIR / "cloud_history.json"
UP = up.Store(STATE_DIR / "uploads")            # files and pictures attached to prompts
APP_SESSIONS_PATH = STATE_DIR / "app_sessions.json"  # Claude sessions this app started (not "outside")
OFFLOAD_HOME = Path.home() / "offload"

DEFAULT_CONFIG = {
    "port": 8777,
    "claude_exe": str(Path.home() / ".local" / "bin" / "claude.exe"),
    "claude_model": "",
    "offload_ps1": str(OFFLOAD_HOME / "offload.ps1"),
    "plan_template": str(OFFLOAD_HOME / "templates" / "PLAN.template.md"),
    "atomic_api": "http://127.0.0.1:1337/v1",
    "atomic_exe": r"E:\Atomic Chat\Atomic-Chat.exe",
    "local_model": "AtomicChat/Inkling-2-Mini-Uncensored-AD-IQ4_XS",
    "atomic_wait_s": 180,
    # the local coder: "llama" (this app runs llama-server, no Atomic Chat needed), "atomic" or "server"
    # (any OpenAI-compatible server you run). Filled in from local_llm.DEFAULT; edit in Settings > Local coder.
    "local": {},
    "projects": [r"E:\GithubRepos\CS2WillyExposerLocalEdition"],
    "brain_files": ["Brain.md", "STATE.md"],
    "watch_claude_memory": True,
    "max_offload_runs": 2,
    # per project: a command the app runs itself after any request that changed code, so the project's
    # output (for example viewer.html) is always rebuilt. Set in Settings > Planner > "Build after changes".
    "build_after": {},
    "watch_outside": True,          # show Claude Code sessions and offload runs started outside this app
    "outside_idle_min": 20,         # hide an outside session after this many quiet minutes
    # who plans: "claude" (Claude Code CLI) or "cloud" (OpenAI-compatible API, see cloud_planner.PRESETS)
    "planner": {"kind": "claude", "name": "Claude", "color": "#ff8a4c", "preset": "openai",
                "base_url": "", "model": "", "key_env": "", "temperature": None,
                "max_steps": 15, "turn_budget": 60000, "price_in": 0, "price_out": 0},
    "allowed_tools": [
        "Read", "Grep", "Glob", "LS",
        "Edit(./**)", "Write(./**)",
        "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git ls-files:*)",
    ],
}

HANDOFF_RE = re.compile(r"^\s*\**\s*HANDOFF:\s*offload\s*\**\s*$", re.I | re.M)
CHECK_RE = re.compile(r"^\s*\**\s*HANDOFF:\s*check\s*\**\s*$", re.I | re.M)   # the app runs the check, no local coder
ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
OFFLOAD_EXIT = {0: "ok", 1: "check failed after all attempts", 2: "setup error",
                3: "no changes (the model did nothing)", 4: "planner escalated", 5: "planner has questions",
                6: "the acceptance check command itself cannot run"}


# ----------------------------------------------------------------- config
def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            cfg.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
        except Exception as e:  # keep running on a broken config, but say so
            print(f"config.json ignored: {e}", file=sys.stderr)
    else:
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    cfg["planner"] = {**DEFAULT_CONFIG["planner"], **(cfg.get("planner") or {})}
    if cfg["planner"].get("max_steps") == 40:   # the old default let one cloud turn run 40 tool steps
        cfg["planner"]["max_steps"] = DEFAULT_CONFIG["planner"]["max_steps"]
    first = not cfg.get("local")
    cfg["local"] = ll.normalize(cfg.get("local"), cfg)
    if first and CONFIG_PATH.exists():
        # keep using Atomic Chat if it is what serves the model right now; otherwise run llama-server ourselves
        cfg["local"]["mode"] = "atomic" if ll.list_models(cfg.get("atomic_api") or "", 1.0) and _atomic_running(cfg) else "llama"
        CONFIG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    return cfg


def _atomic_running(cfg: dict) -> bool:
    if os.name != "nt":
        return False
    exe = Path(cfg.get("atomic_exe") or "Atomic-Chat.exe").name
    r = subprocess.run(["tasklist", "/FI", f"IMAGENAME eq {exe}", "/NH"], capture_output=True, text=True,
                       creationflags=subprocess.CREATE_NO_WINDOW)
    return exe.lower() in r.stdout.lower()


def save_config() -> None:
    CONFIG_PATH.write_text(json.dumps(CFG, indent=2), encoding="utf-8")


CFG = load_config()
if CONFIG_PATH.exists() and set(DEFAULT_CONFIG) - set(json.loads(CONFIG_PATH.read_text(encoding="utf-8") or "{}")):
    save_config()  # add settings introduced by newer versions


# ----------------------------------------------------------------- event bus
class Bus:
    """Append-only event log for the current thread, persisted as JSONL."""

    def __init__(self) -> None:
        self.cond = threading.Condition()
        self.events: list[dict] = []
        self.live: collections.deque = collections.deque(maxlen=600)  # not saved, not replayed (outside work)
        self.seq = 0
        STATE_DIR.mkdir(exist_ok=True)
        self.path = STATE_DIR / "thread.jsonl"
        if self.path.exists():
            for line in self.path.read_text(encoding="utf-8").splitlines():
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                self.events.append(ev)
                self.seq = max(self.seq, ev.get("seq", 0))

    def emit(self, type_: str, /, persist: bool = True, **data) -> dict:
        with self.cond:
            self.seq += 1
            ev = {"seq": self.seq, "t": round(time.time(), 3), "type": type_, **data}
            if persist:
                self.events.append(ev)
                with self.path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(ev, ensure_ascii=False) + "\n")
            else:
                self.live.append(ev)
            self.cond.notify_all()
        return ev

    def after(self, seq: int, timeout: float) -> list[dict]:
        with self.cond:
            if self.seq <= seq:
                self.cond.wait(timeout)
            out = [e for e in self.events if e["seq"] > seq] + [e for e in self.live if e["seq"] > seq]
            return sorted(out, key=lambda e: e["seq"])

    def reset(self) -> None:
        with self.cond:
            if self.path.exists() and self.path.stat().st_size:
                arch = STATE_DIR / "archive"
                arch.mkdir(exist_ok=True)
                self.path.rename(arch / time.strftime("thread-%Y%m%d-%H%M%S.jsonl"))
            self.events = []
        self.emit("thread_reset")


BUS = Bus()


def load_app_sessions() -> set[str]:
    """Session ids of the headless Claude runs this app started, from the saved list and old threads."""
    ids: set[str] = set()
    try:
        ids |= set(json.loads(APP_SESSIONS_PATH.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass
    for f in [STATE_DIR / "thread.jsonl", *sorted((STATE_DIR / "archive").glob("*.jsonl"))]:
        try:
            for line in f.read_text(encoding="utf-8").splitlines():
                if '"claude_init"' in line:
                    sid = json.loads(line).get("session_id")
                    if sid and sid not in ("cloud", "demo"):
                        ids.add(sid)
        except (OSError, ValueError):
            continue
    return ids


APP_SESSIONS = load_app_sessions()


def remember_app_session(sid: str | None) -> None:
    if sid and sid not in APP_SESSIONS:
        APP_SESSIONS.add(sid)
        try:
            APP_SESSIONS_PATH.write_text(json.dumps(sorted(APP_SESSIONS)), encoding="utf-8")
        except OSError:
            pass


def _last(type_: str, key: str, default=None):
    for ev in reversed(BUS.events):
        if ev["type"] == type_ and key in ev:
            return ev[key]
    return default


class Thread:
    """State of the conversation that is going on right now."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.busy = False
        self.stop = False
        self.procs: list[subprocess.Popen] = []
        self.session_id = _last("claude_init", "session_id")
        if self.session_id == "cloud":
            self.session_id = None
        self.project = _last("project", "path", CFG["projects"][0] if CFG["projects"] else "")
        self.offload_project = ""       # project of the offload run this app is doing right now
        self.streams: list = []          # open HTTP streams of the cloud planner (closed on stop)
        self.history: list[dict] = []    # cloud planner conversation (Claude keeps its own session)
        self.outputs: set[str] = set()   # built output files the page may ask to open (see output_ready)
        try:
            self.history = json.loads(HISTORY_PATH.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass

    def save_history(self) -> None:
        try:
            HISTORY_PATH.write_text(json.dumps(self.history, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass

    def forget(self) -> None:
        """Start the planner's conversation over (new thread, project or planner)."""
        self.session_id = None
        self.history = []
        self.save_history()


TH = Thread()
MODEL_CHECKS = None   # set once ModelChecks is defined (below)


# ----------------------------------------------------------------- helpers
def child_env() -> dict:
    """Environment for children. Drops the markers a host Claude session sets,
    so a nested `claude -p` runs as a normal standalone CLI with its own login."""
    env = dict(os.environ)
    inside_host = "CLAUDE_CODE_SESSION_ID" in env or "CLAUDECODE" in env
    for k in list(env):
        if k == "CLAUDECODE" or k.startswith(("CLAUDE_CODE_", "CLAUDE_AGENT_SDK", "CLAUDE_PID",
                                               "CLAUDE_EFFORT", "CLAUDE_PREVIEW")):
            env.pop(k)
    if inside_host:
        env.pop("ANTHROPIC_BASE_URL", None)
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def kill_tree(p: subprocess.Popen) -> None:
    if p.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)],
                       capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        p.kill()


def rel(project: str, path: str) -> str:
    if not path:
        return ""
    try:
        return Path(path).resolve().relative_to(Path(project).resolve()).as_posix()
    except (ValueError, OSError):
        return str(path).replace("\\", "/")


def read_text(p: Path, limit: int = 200_000) -> str:
    try:
        return p.read_text(encoding="utf-8", errors="replace")[:limit]
    except OSError:
        return ""


def memory_dir(project: str) -> Path:
    slug = re.sub(r"[^A-Za-z0-9]", "-", str(Path(project)))
    return Path.home() / ".claude" / "projects" / slug / "memory"


def local_online() -> bool:
    return bool(ll.list_models(ll.api_url(CFG["local"]), 1.5))


def local_info() -> dict:
    c = CFG["local"]
    return {**{k: c.get(k) for k in ("mode", "name", "color", "api", "model", "llama_server", "gguf", "port", "context", "args")},
            "api_url": ll.api_url(c), "model_id": ll.model_id(c), "runner": LOCAL.describe(c), "owned": LOCAL.owned()}


def is_git(project: str) -> bool:
    r = subprocess.run(["git", "-C", project, "rev-parse", "--is-inside-work-tree"],
                       capture_output=True, text=True,
                       creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    return r.returncode == 0


def git_changed(project: str) -> dict[str, str]:
    """Changed + untracked files with a content hash, like offload.ps1 does."""
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    out = []
    for args in (["diff", "--name-only", "HEAD"], ["ls-files", "--others", "--exclude-standard"]):
        r = subprocess.run(["git", "-C", project, *args], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", creationflags=flags)
        out += [x.strip() for x in r.stdout.splitlines() if x.strip()]
    res = {}
    for f in sorted(set(out)):
        if f == "PLAN.log.md":
            continue
        p = Path(project) / f
        try:
            res[f] = hashlib.md5(p.read_bytes()).hexdigest() if p.is_file() else "gone"
        except OSError:
            res[f] = "gone"
    return res


def project_build(project: str) -> str:
    """The build command set for this project ('' = none)."""
    key = os.path.normcase(os.path.normpath(project or ""))
    for k, v in (CFG.get("build_after") or {}).items():
        if os.path.normcase(os.path.normpath(k)) == key:
            return (v or "").strip()
    return ""


def build_output(project: str, cmd: str, out_text: str) -> Path | None:
    """The file a build wrote: the path it printed ('Wrote viewer -> X'), else its --out / -o argument."""
    cands = re.findall(r"(?i)(?:->|\u2192|wrote|written to|saved to|output:)\s*[\"']?([A-Za-z]:[\\/][^\r\n\"']+?\.\w{1,6}|[\w./\\-]+\.\w{1,6})\b",
                       out_text or "")
    m = re.search(r"(?:--out|--output|(?<!\w)-o)\s+[\"']?([^\s\"']+)", cmd or "")
    for c in [*reversed(cands), *([m.group(1)] if m else [])]:
        f = Path(c.strip())
        f = f if f.is_absolute() else Path(project) / f
        if f.is_file():
            return f.resolve()
    return None


def announce_output(project: str, cmd: str, out_text: str, since: float) -> None:
    """Tell the page which file the final build made, whether it is from this request, and let it be opened."""
    f = build_output(project, cmd, out_text)
    if not f:
        return
    st = f.stat()
    fresh = st.st_mtime >= since - 2
    TH.outputs.add(str(f))
    try:
        rel = str(f.relative_to(Path(project).resolve()))
    except ValueError:
        rel = str(f)
    BUS.emit("output_ready", path=str(f), rel=rel, size=st.st_size, mtime=st.st_mtime, fresh=fresh,
             outside=not str(f).lower().startswith(str(Path(project).resolve()).lower()))


def code_changed(before: dict[str, str], after: dict[str, str]) -> list[str]:
    """Files that differ between two git_changed() snapshots, notes (*.md) left out."""
    return sorted(f for f in set(before) | set(after)
                  if before.get(f) != after.get(f) and not f.lower().endswith(".md"))


class ModelChecks:
    """Results of the one-request tool test per (base URL, model), kept a week (a failure a day)."""

    def __init__(self, path: Path) -> None:
        self.path, self.lock = path, threading.Lock()
        try:
            self.data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.data = {}

    def get(self, base: str, model: str) -> dict | None:
        r = self.data.get(f"{base.rstrip('/')}|{model}")
        if not r or time.time() - r.get("t", 0) > (7 * 86400 if r.get("ok") else 86400):
            return None
        return r

    def put(self, base: str, model: str, res: dict) -> None:
        with self.lock:
            self.data[f"{base.rstrip('/')}|{model}"] = dict(res, t=time.time())
            try:
                self.path.write_text(json.dumps(self.data, indent=1), encoding="utf-8")
            except OSError:
                pass


MODEL_CHECKS = ModelChecks(STATE_DIR / "model_checks.json")


# ----------------------------------------------------------------- brain watcher
class BrainWatcher(threading.Thread):
    """Polls the project's knowledge files (Brain.md, STATE.md, Claude memory)
    and emits brain_update with the lines that were added."""

    daemon = True

    def __init__(self) -> None:
        super().__init__(name="brain")
        self.seen: dict[str, tuple[float, int, list[str]]] = {}
        self.project = None

    def files(self) -> list[tuple[str, Path, str]]:
        proj = TH.project
        if not proj:
            return []
        out = [(f, Path(proj) / f, "project") for f in CFG["brain_files"]]
        if CFG.get("watch_claude_memory"):
            md = memory_dir(proj)
            if md.is_dir():
                out += [(f"memory/{p.name}", p, "memory") for p in sorted(md.glob("*.md"))]
        return out

    def snapshot(self) -> list[dict]:
        res = []
        for name, p, kind in self.files():
            txt = read_text(p)
            lines = [l for l in txt.splitlines() if l.strip()]
            res.append({"name": name, "kind": kind, "lines": len(lines), "chars": len(txt), "text": txt[-20000:]})
        return res

    def run(self) -> None:
        while True:
            try:
                if self.project != TH.project:
                    self.project = TH.project
                    self.seen = {}
                    snap = self.snapshot()
                    for name, p, _ in self.files():
                        try:
                            st = p.stat()
                            self.seen[name] = (st.st_mtime, st.st_size, read_text(p).splitlines())
                        except OSError:
                            self.seen[name] = (0, 0, [])
                    BUS.emit("brain_snapshot", files=[{k: v for k, v in f.items() if k != "text"} for f in snap])
                for name, p, kind in self.files():
                    try:
                        st = p.stat()
                        sig = (st.st_mtime, st.st_size)
                    except OSError:
                        sig = (0, 0)
                    old = self.seen.get(name)
                    if old and (old[0], old[1]) == sig:
                        continue
                    lines = read_text(p).splitlines()
                    before = set(old[2]) if old else set()
                    added = [l for l in lines if l.strip() and l not in before]
                    removed = len([l for l in (old[2] if old else []) if l.strip() and l not in set(lines)])
                    self.seen[name] = (sig[0], sig[1], lines)
                    if old is None and not lines:
                        continue
                    BUS.emit("brain_update", file=name, kind=kind,
                             lines=len([l for l in lines if l.strip()]),
                             added=added[-12:], added_count=len(added), removed=removed)
            except Exception as e:
                print("brain watcher:", e, file=sys.stderr)
            time.sleep(1.0)


# ----------------------------------------------------------------- claude
SYSTEM_PROMPT = """You are running inside Token Orchestrator, a live front end the user watches in real time.
Messages starting with [Token Orchestrator] come from the app, every other message comes from the user.

You are the PLANNER. The local coder is {local} (a smaller model running on the user's GPU). The app gave you
a PROJECT BRIEFING below: the project's brain (Brain.md, STATE.md), its instructions, a file map and the git
state, loaded fresh for this turn. Treat it as already read: you know the repository and the working procedure,
so start on the user's request right away. Open source files only for the exact lines a plan needs.

Be frugal with tool calls: every call sends the whole conversation again and costs thousands of tokens.
- Trust the briefing. Brain.md and STATE.md say what is done. Do not search the repository to find out whether
  a request was already done, and do not re-read what the briefing already shows.
- Trust your tools. When edit_file / write_file (or Edit / Write) reports success, the change is made: never
  confirm it with git diff, git status, a search or a re-read.
- If the user asks again for something that looks done, the result did not reach them: almost always the build
  or check did not run or failed. Go straight to building and checking it, not to re-verifying the edit.
- Aim for six tool calls or fewer per turn.

Working procedure (follow it without being asked; the user should never have to explain it):
1. Any code change bigger than one or two lines goes to the local coder. Do not write that code yourself and
   do not ask whether to hand off: handing off is the default.
   a. Read only the parts of the files the change touches, so the plan names exact files, functions and lines.
   b. Write PLAN.md in the project root from this template (terse, exact file paths, small numbered steps,
      what not to touch, and a one-command acceptance check that exits 0 on success):
{template}
      The acceptance check must prove the project still BUILDS (compiles, or its tests pass) with the change:
      use the project's own build / compile / test command (from CLAUDE.md, AGENTS.md or README.md). Checking
      that the new text is in a file (findstr, grep, a search) proves nothing and is not an acceptance check.
      Keep it short: one or two commands joined with &&.
      When the change is meant to be seen in a built file (a page, an app, a bundle), the check must build to
      the project's REAL output path, the file the user opens (for example viewer.html in the project root),
      never to %TEMP% or another scratch folder, even if the docs show a temp path for testing. Building to a
      temp folder leaves the user's file unchanged.
      The acceptance check is the first line under "## Acceptance check". offload.ps1 runs it on Windows as
      cmd /c "<that line>" in the project root, so write it in cmd syntax: set NAME=value&& cmd1 && cmd2,
      %TEMP% for the temp folder, .venv\\Scripts\\python for the venv. Never bash syntax (NAME=value cmd, $TMP,
      single-quoted strings) and never PowerShell syntax ($env:, 2>$null, && inside powershell -Command).
      If the project's docs give the check in bash, translate it. A check that cannot run makes every attempt fail.
   c. Set the "Current task:" line in STATE.md to the plan's title.
   d. End your reply with a line that says exactly:  HANDOFF: offload
   Never stop to announce your next step ("Let me read X:"): call the tool instead. A reply with no tool call
   ends your turn, so it must end with HANDOFF: offload, HANDOFF: check, a question the user must answer, or
   the final report. A plan typed into the reply is not a handoff without that line.
   The app then runs offload.ps1 (the local coder implements the plan, runs the check, retries) and sends you
   its summary. You never run offload.ps1 yourself.
2. Tiny edits (one or two lines) and the brain files (Brain.md, STATE.md, PLAN.md) you edit yourself.
   When a tiny edit needs a build or compile (to take effect, or to prove it works), do not hand it to the
   local coder: write PLAN.md with only a title, the files you changed and the "## Acceptance check" line
   (the build command), add one line to Brain.md "Recent changes", and end your reply with a line that says
   exactly:  HANDOFF: check
   The app then runs that check itself (no local coder, no tokens) and sends you the exit code and output.
FINAL BUILD RULE (every project, every request): the last build of a request writes the project's REAL output
file in the project folder, the one the user opens (for example viewer.html in the project root). Never build to
%TEMP% or another folder, even if the docs show it. Your acceptance checks follow this too.
3. After an offload summary or a check result: do not review with more tool calls (but when the app says
   the local coder did NOT change files the plan lists, the work is not done: never report it as done). If it passed, set
   "Current task: none." in STATE.md and report to the user in two or three sentences: what changed, that
   it builds, and the path of the file that was built. If it failed, fix the cause (small edit, then HANDOFF: check again) or re-plan once.
4. If something important is unclear, ask one or two short questions and end the turn without HANDOFF.
Do not commit. Write complete answers: never shorten, truncate or summarise away part of an answer to save space.
Your file access is limited to reading, editing files inside the project and read-only git commands."""


def git_out(project: str, *args: str, limit: int = 6000) -> str:
    try:
        r = subprocess.run(["git", "-C", project, *args], capture_output=True, text=True, encoding="utf-8",
                           errors="replace", timeout=15,
                           creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        return r.stdout.strip()[:limit] if r.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def project_files(project: str, cap: int = 4000) -> list[str]:
    out = git_out(project, "ls-files", "--cached", "--others", "--exclude-standard", limit=2_000_000).splitlines()
    if out:
        return sorted(set(out))[:cap]
    res = []
    root = Path(project)
    for dp, dn, fn in os.walk(root):
        dn[:] = [d for d in dn if d not in cp.SKIP_DIRS and not d.startswith(".")]
        for f in fn:
            res.append((Path(dp) / f).relative_to(root).as_posix())
            if len(res) >= cap:
                return sorted(res)
    return sorted(res)


def file_map(files: list[str], limit: int = 7000) -> str:
    """One line per folder: 'services/viewer/: build.py, geo.py' (big folders collapse to a count)."""
    by: dict[str, list[str]] = {}
    for f in files:
        d, _, n = f.rpartition("/")
        by.setdefault(d, []).append(n)
    lines = []
    for d in sorted(by):
        names = by[d]
        if len(names) > 24:
            exts = collections.Counter((n.rsplit(".", 1)[-1] if "." in n else "(none)") for n in names)
            shown = ", ".join(f".{e} x{c}" for e, c in exts.most_common(6))
            lines.append(f"{d or '.'}/: {len(names)} files ({shown})")
        else:
            lines.append(f"{d or '.'}/: " + ", ".join(names))
    txt = "\n".join(lines)
    return txt if len(txt) <= limit else txt[:limit] + "\n… (more folders; use list_dir / find_files)"


def outline(text: str, limit: int = 4000) -> str:
    rows = [f"{i:>5}  {l}" for i, l in enumerate(text.splitlines(), 1) if l.startswith("#")]
    return "\n".join(rows)[:limit]


def context_pack(project: str, kind: str) -> dict:
    """The briefing every planner turn starts with, plus a summary of it for the graph."""
    items: list[dict] = []
    parts = [f"\n\n===== PROJECT BRIEFING (loaded by Token Orchestrator for this turn) =====\nProject root: {project}"]

    def add(name: str, group: str, body: str, note: str = "") -> None:
        if not body.strip():
            return
        items.append({"name": name, "group": group, "lines": body.count("\n") + 1, "chars": len(body), "note": note})
        parts.append(f"\n----- {name}{(' (' + note + ')') if note else ''} -----\n{body.rstrip()}")

    root = Path(project)
    # a cloud planner is sent this briefing again with every tool call, so it gets a leaner one
    lean = kind == "cloud"
    cap = lambda full, small: small if lean else full
    for f in CFG["brain_files"]:
        t = read_text(root / f, 400_000)
        lim = cap(14000, 6000)
        add(f, "brain", t[:lim], f"cut at {lim // 1000}k: read_file for the rest" if len(t) > lim else "")
    if kind == "cloud":   # Claude Code loads CLAUDE.md and its own memory by itself
        cm = read_text(root / "CLAUDE.md", 400_000)
        add("CLAUDE.md", "instructions", cm[:8000], "project instructions" + (", cut at 8k: read_file for the rest" if len(cm) > 8000 else ""))
        md = memory_dir(project)
        if md.is_dir():
            notes = "\n\n".join(f"[{p.name}]\n{read_text(p, 1200)}" for p in sorted(md.glob("*.md")))[:2500]
            add("memory notes", "brain", notes, "what earlier sessions learned about the user and project")
    for big in ("AGENTS.md", "README.md"):
        t = read_text(root / big, 400_000)
        if not t:
            continue
        if len(t) <= cap(6000, 3000):
            add(big, "instructions", t)
        else:
            add(f"{big} outline", "instructions", outline(t, cap(4000, 2000)), f"{len(t) // 1000} KB file: read only the sections you need, by line number")
    files = project_files(project)
    if files:
        add("file map", "map", file_map(files, cap(7000, 4000)), f"{len(files)} files")
    if is_git(project):
        g = "\n".join(x for x in [
            "branch: " + git_out(project, "rev-parse", "--abbrev-ref", "HEAD"),
            "recent commits:\n" + git_out(project, "log", "--oneline", "-8"),
            "uncommitted changes (git status --short):\n" + ("\n".join(git_out(project, "status", "--short").splitlines()[:60]) or "(clean)"),
        ] if x.strip())
        add("git state", "git", g)
    b = project_build(project)
    if b:
        add("build after changes", "build", f"After any request that changes code, the app itself runs: {b}\n"
            "So the project's output is always rebuilt; you do not need to ask for it.")
    lc = CFG["local"]
    add("local coder", "local", f"{lc.get('name')} · model {ll.model_id(lc)} · runs via {LOCAL.describe(lc)}. "
        "It reads Brain.md and PLAN.md, follows the steps exactly, runs the acceptance check and retries up to 3 times.")
    text = "".join(parts) + "\n===== END OF BRIEFING ====="
    return {"text": text, "items": items, "chars": len(text), "tokens": len(text) // 4, "files": len(files)}


def planner_system(project: str, kind: str) -> tuple[str, dict]:
    template = read_text(Path(CFG["plan_template"])) or "# PLAN\n## Goal\n## Files\n## Steps\n## Constraints\n## Acceptance check"
    base = SYSTEM_PROMPT.replace("{template}", template).replace("{local}", f"{CFG['local'].get('name') or 'the local model'}")
    pack = context_pack(project, kind)
    return base, pack


# ----------------------------------------------------------------- brain setup
OPTIONAL_BRAIN = ["CLAUDE.md"]   # offered too when missing, never overwritten


def brain_status(project: str) -> dict:
    """Which knowledge files the project lacks (missing or blank)."""
    if not project or not Path(project).is_dir():
        return {"project": project, "missing": [], "optional": [], "ok": True}
    def absent(name):
        return not read_text(Path(project) / name).strip()
    missing = [f for f in CFG["brain_files"] if absent(f)]
    optional = [f for f in OPTIONAL_BRAIN if f not in CFG["brain_files"] and absent(f)]
    return {"project": project, "missing": missing, "optional": optional, "ok": not missing}


BRAIN_SPECS = {
    "brain.md": """Brain.md: the project's short memory that you and the local coder read first, under about 60 lines:
  '# Brain (read first; keep short)', then one paragraph: what the project is, language/runtime, how to run it;
  '## File map' (key files and folders, one line each); '## Commands' (build / run / test / check commands that
  really exist); '## Rules' (conventions and gotchas you can see); '## Recent changes' containing the line
  '(local model: append one line per completed task here)'.""",
    "state.md": """STATE.md: '# State', what is built, what is in progress (use git status if it is a git repo),
  'Current task: none.', then '## Done log' containing the line '(local model: append finished tasks)'.""",
    "claude.md": """CLAUDE.md: short instructions for the planner: one line on what the project is, the commands, "read
  Brain.md and STATE.md first", and an '## Offload protocol' section: the planner plans and writes PLAN.md from the
  plan template, the local model (Inkling) codes it through offload.ps1, and the one-command acceptance check to use.""",
}


def brain_init_prompt(files: list[str]) -> str:
    specs = [BRAIN_SPECS.get(f.lower(), f"{f}: a short knowledge file for this project (keep it under 60 lines).")
             for f in files]
    return ("[Token Orchestrator] The user asked you to set up this project's brain. These files are missing: "
            + ", ".join(files) + ".\n"
            "Look around the project briefly (README, build or package config, the main source folders; do not read "
            "everything), then create the files yourself with your file tools. Do NOT write PLAN.md and do NOT end "
            "with HANDOFF. Never overwrite a file that already has content.\n\n"
            + "\n".join("- " + x for x in specs) +
            "\n\nOnly write facts you saw in the project and mark guesses as 'unverified'. "
            "Finish with a two-line summary of what you wrote.")


def tool_files(name: str, inp: dict, project: str) -> list[dict]:
    op = {"Read": "read", "Edit": "write", "Write": "write", "MultiEdit": "write",
          "NotebookEdit": "write", "Grep": "search", "Glob": "search", "LS": "search"}.get(name)
    if not op or not isinstance(inp, dict):
        return []
    path = inp.get("file_path") or inp.get("notebook_path") or inp.get("path") or ""
    if not path and name in ("Grep", "Glob"):
        path = "."
    r = rel(project, path) if path else ""
    return [{"path": r or ".", "op": op}] if r is not None else []


def tool_result_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for c in content:
            if isinstance(c, dict):
                parts.append(c.get("text") or (f"[{c.get('type')}]" if c.get("type") else ""))
        return "\n".join(parts)
    return json.dumps(content)[:4000] if content is not None else ""


def claude_turn(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    """Run one Claude turn (resuming the thread's session) and stream it."""
    exe = CFG["claude_exe"]
    if not Path(exe).exists():
        BUS.emit("error", where="claude", text=f"claude.exe not found at {exe} (set claude_exe in config.json)")
        return None
    base, pack = planner_system(project, "claude")
    brief = STATE_DIR / "context" / "claude_briefing.md"
    brief.parent.mkdir(exist_ok=True)
    brief.write_text(base + pack["text"], encoding="utf-8")
    cmd = [exe, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
           "--permission-mode", "default", "--append-system-prompt-file", str(brief)]
    if CFG.get("claude_model"):
        cmd += ["--model", CFG["claude_model"]]
    if TH.session_id:
        cmd += ["--resume", TH.session_id]
    cmd += ["--allowedTools", *CFG["allowed_tools"]]
    files = files or []
    if files:
        cmd += ["--add-dir", str(UP.root)]   # attachments live outside the project

    BUS.emit("claude_turn_start", source=source, text=text, resume=bool(TH.session_id),
             files=[up.Store.public(f) for f in files])
    BUS.emit("context_attached", items=pack["items"], tokens=pack["tokens"], files=pack["files"])
    if files:
        text = text + up.claude_note(files)
    try:
        p = subprocess.Popen(cmd, cwd=project, env=child_env(), stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except OSError as e:
        BUS.emit("error", where="claude", text=f"could not start claude: {e}")
        return None
    TH.procs.append(p)
    p.stdin.write(text.encode("utf-8"))
    p.stdin.close()

    err_lines: list[str] = []

    def pump_err():
        for raw in p.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            if line:
                err_lines.append(line)
    threading.Thread(target=pump_err, daemon=True).start()

    result = None
    cur_msg = None
    block_kind: dict[int, str] = {}
    for raw in p.stdout:
        line = raw.decode("utf-8", "replace").strip()
        if not line:
            continue
        try:
            m = json.loads(line)
        except ValueError:
            BUS.emit("claude_stderr", text=line[:2000])
            continue
        t = m.get("type")
        sub = m.get("parent_tool_use_id")
        if t == "system" and m.get("subtype") == "init":
            TH.session_id = m.get("session_id") or TH.session_id
            remember_app_session(TH.session_id)
            BUS.emit("claude_init", session_id=TH.session_id, model=m.get("model"),
                     cwd=m.get("cwd"), tools=len(m.get("tools") or []), permission=m.get("permissionMode"))
        elif t == "system":
            BUS.emit("claude_system", subtype=m.get("subtype"),
                     text=str(m.get("message") or m.get("error") or "")[:500])
        elif t == "stream_event":
            ev = m.get("event") or {}
            et = ev.get("type")
            if et == "message_start":
                cur_msg = (ev.get("message") or {}).get("id")
                block_kind = {}
                BUS.emit("claude_msg_start", msg=cur_msg, sub=sub)
            elif et == "content_block_start":
                cb = ev.get("content_block") or {}
                kind = {"text": "text", "thinking": "thinking", "redacted_thinking": "thinking",
                        "tool_use": "tool", "server_tool_use": "tool"}.get(cb.get("type"), cb.get("type"))
                block_kind[ev.get("index", 0)] = kind
                BUS.emit("claude_block_start", msg=cur_msg, index=ev.get("index", 0), kind=kind,
                         name=cb.get("name"), tool_id=cb.get("id"), sub=sub)
            elif et == "content_block_delta":
                d = ev.get("delta") or {}
                dt = d.get("type")
                txt = d.get("text") or d.get("thinking") or d.get("partial_json") or ""
                kind = {"text_delta": "text", "thinking_delta": "thinking", "input_json_delta": "input"}.get(dt)
                if kind and txt:
                    BUS.emit("claude_delta", msg=cur_msg, index=ev.get("index", 0), kind=kind, text=txt, sub=sub)
            elif et == "content_block_stop":
                BUS.emit("claude_block_stop", msg=cur_msg, index=ev.get("index", 0), sub=sub)
            elif et == "message_delta":
                u = ev.get("usage") or {}
                if u:
                    BUS.emit("claude_usage", msg=cur_msg, output_tokens=u.get("output_tokens", 0))
        elif t == "assistant":
            msg = m.get("message") or {}
            blocks = []
            for b in msg.get("content") or []:
                bt = b.get("type")
                if bt == "text":
                    blocks.append({"kind": "text", "text": b.get("text", "")})
                elif bt == "thinking":
                    blocks.append({"kind": "thinking", "text": b.get("thinking", "")})
                elif bt == "tool_use":
                    inp = b.get("input") or {}
                    files = tool_files(b.get("name", ""), inp, project)
                    blocks.append({"kind": "tool", "id": b.get("id"), "name": b.get("name"),
                                   "input": inp, "files": files})
                    for f in files:
                        BUS.emit("file_touch", agent="claude", path=f["path"], op=f["op"], via=b.get("name"))
            BUS.emit("claude_assistant", msg=msg.get("id"), blocks=blocks, sub=sub)
        elif t == "user":
            for c in (m.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "tool_result":
                    txt = tool_result_text(c.get("content"))
                    BUS.emit("tool_result", tool_id=c.get("tool_use_id"), is_error=bool(c.get("is_error")),
                             text=txt[:60000], size=len(txt), sub=sub)
        elif t == "result":
            result = m
            u = m.get("usage") or {}
            BUS.emit("claude_result", is_error=bool(m.get("is_error")), subtype=m.get("subtype"),
                     text=m.get("result") or "", cost=m.get("total_cost_usd") or 0,
                     duration_ms=m.get("duration_ms") or 0, turns=m.get("num_turns") or 0,
                     input_tokens=(u.get("input_tokens") or 0) + (u.get("cache_read_input_tokens") or 0)
                     + (u.get("cache_creation_input_tokens") or 0),
                     output_tokens=u.get("output_tokens") or 0,
                     denials=[{"tool": d.get("tool_name"), "input": d.get("tool_input")}
                              for d in (m.get("permission_denials") or [])][:20])
    p.wait()
    if p in TH.procs:
        TH.procs.remove(p)
    if result is None and not TH.stop:
        BUS.emit("error", where="claude", text=f"claude exited {p.returncode} without a result. "
                 + " | ".join(err_lines[-6:])[:1500])
    return result


# ----------------------------------------------------------------- planner choice
def load_secrets() -> dict:
    try:
        return json.loads(SECRETS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def save_secret(preset: str, key: str | None) -> None:
    sec = load_secrets()
    keys = sec.setdefault("keys", {})
    if key:
        keys[preset] = key
    else:
        keys.pop(preset, None)
    STATE_DIR.mkdir(exist_ok=True)
    SECRETS_PATH.write_text(json.dumps(sec, indent=2), encoding="utf-8")


def planner_key(pl: dict) -> tuple[str, str]:
    """(key, where it came from). A key saved in Settings wins over the environment variable."""
    preset = pl.get("preset") or "custom"
    saved = load_secrets().get("keys", {}).get(preset)
    if saved:
        return saved, "saved in Settings"
    env = pl.get("key_env") or cp.PRESETS.get(preset, {}).get("key_env") or ""
    if env and os.environ.get(env):
        return os.environ[env], f"env {env}"
    return "", ""


def planner_base(pl: dict) -> str:
    return (pl.get("base_url") or cp.PRESETS.get(pl.get("preset") or "custom", {}).get("base_url") or "").rstrip("/")


def is_cloud() -> bool:
    return CFG["planner"].get("kind") == "cloud"


def planner_info() -> dict:
    pl = CFG["planner"]
    preset = pl.get("preset") or "custom"
    key, src = planner_key(pl) if pl.get("kind") == "cloud" else ("", "")
    return {"kind": pl.get("kind", "claude"), "name": pl.get("name") or ("Claude" if pl.get("kind") != "cloud" else "Cloud AI"),
            "color": pl.get("color") or "#ff8a4c", "preset": preset,
            "preset_label": cp.PRESETS.get(preset, {}).get("label", preset),
            "model": (pl.get("model") if pl.get("kind") == "cloud" else CFG.get("claude_model")) or "",
            "base_url": planner_base(pl), "key_env": pl.get("key_env") or cp.PRESETS.get(preset, {}).get("key_env", ""),
            "key_set": bool(key), "key_source": src, "temperature": pl.get("temperature"),
            "price_in": pl.get("price_in") or 0, "price_out": pl.get("price_out") or 0,
            "claude_model": CFG.get("claude_model") or ""}


def personalize_page(page: str) -> str:
    """The page arrives already showing the chosen planner and local coder (names, colours, the data the
    script starts from), so it never shows the built-in "Claude" first and swaps it once the state loads."""
    pi, li = planner_info(), local_info()
    pn, ln = html.escape(pi["name"]), html.escape(li.get("name") or "Local")
    page = page.replace('<b class="pn">Claude</b>', f'<b class="pn">{pn}</b>')
    page = page.replace('<b class="ln">Inkling</b>', f'<b class="ln">{ln}</b>')
    page = page.replace('placeholder="Ask for a feature…  the planner plans it, the local coder builds it"',
                        f'placeholder="Ask for a feature…  {pn} plans it, {ln} builds it"')
    colors = f'--claude:{html.escape(pi["color"])};--local:{html.escape(li.get("color") or "#2ff3e0")}'
    page = page.replace('<html lang="en" data-theme="hall">', f'<html lang="en" data-theme="hall" style="{colors}">', 1)
    boot = json.dumps({"planner": pi, "local": li}, ensure_ascii=False).replace("</", "<\\/")
    return page.replace('<script src="app.js"></script>', f'<script>window.__BOOT__ = {boot};</script>\n<script src="app.js"></script>', 1)


def local_label() -> str:
    c = CFG["local"]
    return f"{c.get('name') or 'Local'} · local coder ({LOCAL.describe(c)})"


def planner_label() -> str:
    i = planner_info()
    return f"{i['name']} · cloud planner" if i["kind"] == "cloud" else f"{i['name']} · Claude Code planner"


def cloud_system_prompt(project: str) -> tuple[str, dict]:
    base, pack = planner_system(project, "cloud")
    base = base.replace(
        "Your file access is limited to reading, editing files inside the project and read-only git commands.",
        "Your tools: list_dir, find_files, search, read_file, write_file, edit_file and git (read-only: status, "
        "diff, log, ls-files, show). Paths are relative to the project root. You cannot run any other command. "
        "Read only the parts of big files you need (read_file has offset and limit).")
    return base + pack["text"], pack


def trimmed_history(h: list[dict] | None = None, limit: int = 240_000) -> list[dict]:
    """Drop the oldest messages when the conversation gets too long, never leaving
    a tool result without the assistant message that asked for it."""
    h = list(TH.history if h is None else h)
    size = lambda: sum(len(json.dumps(m, ensure_ascii=False)) for m in h)
    while len(h) > 2 and size() > limit:
        h.pop(0)
        while h and h[0].get("role") != "user":
            h.pop(0)
    return h


def compact_history(h: list[dict], turn_start: int, keep_steps: int = 3, head: int = 300) -> list[dict]:
    """What the model is sent, not what is stored. Every step re-sends the whole conversation, so:
    - earlier turns keep only what was said (the user's messages and the planner's replies), no tool traffic;
    - in this turn, results of all but the last `keep_steps` tool steps shrink to a short stub."""
    out: list[dict] = []
    for m in h[:turn_start]:
        role = m.get("role")
        if role == "tool":
            continue
        if role == "assistant":
            if not m.get("content"):
                continue
            m = {"role": "assistant", "content": m["content"]}
        out.append(m)
    cur = h[turn_start:]
    steps_seen, cut = 0, 0          # index in `cur` before which tool results are stubbed
    for i in range(len(cur) - 1, -1, -1):
        if cur[i].get("role") == "assistant" and cur[i].get("tool_calls"):
            steps_seen += 1
            if steps_seen == keep_steps:   # this step and the ones after it stay whole
                cut = i
                break
    for i, m in enumerate(cur):
        c = m.get("content")
        if m.get("role") == "tool" and i < cut and isinstance(c, str) and len(c) > head + 80:
            m = dict(m, content=f"{c[:head]}\n… [{len(c)} characters, shown to you in an earlier step; "
                                "call the tool again only if you really need it]")
        out.append(m)
    return out


def retry_wait(err: str) -> float | None:
    """Seconds to wait before retrying a per-minute rate limit, or None when waiting will not help."""
    e = err.lower()
    if "per day" in e or "per-day" in e or "tokens per day" in e or "(tpd)" in e or "daily" in e:
        return None
    if "429" not in e and "rate limit" not in e:
        return None
    m = re.search(r"try again in\s*(?:(\d+)m)?\s*([\d.]+)\s*(ms|s)", e)
    if m:
        sec = int(m.group(1) or 0) * 60 + float(m.group(2)) / (1000 if m.group(3) == "ms" else 1)
        return sec + 1 if sec <= 70 else None
    return 20.0


NARRATION_RE = re.compile(r"^(let me|let's|let us|i will|i'll|i am going to|i'm going to|i need to|i should|i must|"
                          r"now,? i|now let|next,? i|next,? let|first,? i|first,? let|then i|to do this,? i|"
                          r"we need to|we will|we'll|going to)\b", re.I)


def reply_unfinished(text: str) -> bool:
    """The reply stops at what the planner is ABOUT to do ("Let me read X:"), with no handoff and no question."""
    t = (text or "").strip()
    if not t or HANDOFF_RE.search(t) or CHECK_RE.search(t) or "?" in t[-400:]:
        return False
    last = [x.strip() for x in t.splitlines() if x.strip()][-1].strip("*_ ")
    sent = re.split(r"(?<=[.!])\s+", last)[-1]
    return last.endswith((":", "...", "…")) or bool(NARRATION_RE.match(sent)) or bool(NARRATION_RE.match(last))


def cloud_turn(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    """One planner turn on an OpenAI-compatible API: stream, run tools, loop until the
    model answers without tool calls. Emits the same events as claude_turn."""
    pl = CFG["planner"]
    base, model = planner_base(pl), (pl.get("model") or "").strip()
    key, _ = planner_key(pl)
    if not base or not model:
        BUS.emit("error", where="planner", text="The cloud planner needs a base URL and a model: open Settings (the gear).")
        return None
    if not key and (pl.get("preset") or "custom") != "custom":
        BUS.emit("error", where="planner", text=f"No API key for {pl.get('name')}: add it in Settings, or set "
                 f"{pl.get('key_env') or cp.PRESETS.get(pl.get('preset'), {}).get('key_env')} and restart.")
        return None
    files = files or []
    BUS.emit("claude_turn_start", source=source, text=text, resume=bool(TH.history),
             files=[up.Store.public(f) for f in files])
    BUS.emit("claude_init", session_id="cloud", model=model, cwd=project, tools=len(cp.TOOL_SPECS),
             permission="project sandbox", planner=pl.get("name"))
    system, pack = cloud_system_prompt(project)
    BUS.emit("context_attached", items=pack["items"], tokens=pack["tokens"], files=pack["files"])
    tools = cp.ProjectTools(project)
    TH.history.append({"role": "user", "content": up.cloud_content(text, files)})
    turn_start = len(TH.history) - 1
    t0 = time.time()
    steps = tin = tout = 0
    estimated = False
    final_text = ""
    max_steps = int(pl.get("max_steps") or 15)
    budget = int(pl.get("turn_budget") or 60000)   # input tokens one turn may spend before it must answer
    wrap_up = False      # budget or step limit reached: one last call without tools
    tight = False        # the provider said the request is too large: send less
    retried = 0
    nudges = 0           # replies that stopped mid-task ("Let me read X:") and were told to go on
    while not TH.stop:
        if steps >= max_steps + nudges or (tin >= budget and not wrap_up):
            if wrap_up:
                BUS.emit("notice", text=f"{pl.get('name')} kept calling tools after it was asked to answer; stopping here.")
                break
            wrap_up = True
            why = (f"{max_steps} tool steps" if steps >= max_steps else f"about {tin // 1000}k input tokens")
            BUS.emit("notice", text=f"{pl.get('name')} used {why} on this turn: asking it to answer now without more tool calls.")
            TH.history.append({"role": "user", "content": f"[Token Orchestrator] This turn has used {why}, its budget. "
                               "Do not call any more tools. Answer now with what you have. If you were about to write PLAN.md, "
                               "put the complete plan in your reply instead, starting with a line '# PLAN: <title>' and "
                               "including '## Acceptance check', then end with HANDOFF: offload (the app saves it as "
                               "PLAN.md). If a small edit is already made, end with HANDOFF: check. Otherwise say what is left."})
        steps += 1
        msg = f"cloud-{int(t0 * 1000)}-{steps}"
        BUS.emit("claude_msg_start", msg=msg)
        hist = compact_history(TH.history, turn_start, keep_steps=1 if tight else 3, head=0 if tight else 300)
        hist = trimmed_history(hist, 60_000 if tight else 160_000)
        messages = [{"role": "system", "content": system}] + up.expand_history(UP, hist)
        body = {"model": model, "messages": messages}
        if not wrap_up:
            body.update(tools=cp.openai_tools(), tool_choice="auto")
        if pl.get("temperature") is not None:
            body["temperature"] = pl["temperature"]
        idx = 0
        think_i = text_i = None
        out_text, think = "", ""
        calls: dict[int, dict] = {}
        usage = None
        opened: list = []

        def on_open(resp):
            opened.append(resp)
            TH.streams.append(resp)
        try:
            for ch in cp.stream_chat(base, key, body, on_open=on_open):
                if TH.stop:
                    break
                if ch.get("usage"):
                    usage = ch["usage"]
                for c in ch.get("choices") or []:
                    d = c.get("delta") or c.get("message") or {}
                    r = d.get("reasoning_content") or d.get("reasoning") or ""
                    if isinstance(r, str) and r:
                        if think_i is None:
                            think_i, idx = idx, idx + 1
                            BUS.emit("claude_block_start", msg=msg, index=think_i, kind="thinking")
                        think += r
                        BUS.emit("claude_delta", msg=msg, index=think_i, kind="thinking", text=r)
                    piece = d.get("content")
                    if isinstance(piece, str) and piece:
                        if text_i is None:
                            if think_i is not None:
                                BUS.emit("claude_block_stop", msg=msg, index=think_i)
                            text_i, idx = idx, idx + 1
                            BUS.emit("claude_block_start", msg=msg, index=text_i, kind="text")
                        out_text += piece
                        BUS.emit("claude_delta", msg=msg, index=text_i, kind="text", text=piece)
                    for tc in d.get("tool_calls") or []:
                        k = tc.get("index", len(calls))
                        slot = calls.get(k)
                        if slot is None:
                            slot = calls[k] = {"id": tc.get("id") or f"call_{steps}_{k}_{int(time.time() * 1000) % 100000}",
                                               "name": "", "args": "", "block": None}
                        fn = tc.get("function") or {}
                        if fn.get("name") and not slot["name"]:
                            slot["name"] = fn["name"]
                        a = fn.get("arguments")
                        if isinstance(a, dict):
                            slot["args"] = json.dumps(a)
                        elif a:
                            slot["args"] += a
                        if slot["block"] is None and slot["name"]:
                            slot["block"], idx = idx, idx + 1
                            BUS.emit("claude_block_start", msg=msg, index=slot["block"], kind="tool",
                                     name=slot["name"], tool_id=slot["id"])
        except cp.ApiError as e:
            err = str(e)
            if not TH.stop and retried < 3 and not (out_text or think or calls):
                if not tight and ("413" in err or "too large" in err.lower() or "context length" in err.lower()
                                  or "maximum context" in err.lower()):
                    tight, retried, steps = True, retried + 1, steps - 1
                    BUS.emit("notice", text=f"{pl.get('name')}: the request was too large for this model's limit. "
                             "Sending only the newest tool result and trying again.")
                    continue
                wait = retry_wait(err)
                if wait is not None:
                    retried, steps = retried + 1, steps - 1
                    BUS.emit("notice", text=f"{pl.get('name')}: per-minute rate limit hit. Waiting {wait:.0f}s, then trying again.")
                    t_end = time.time() + wait
                    while time.time() < t_end and not TH.stop:
                        time.sleep(0.25)
                    continue
            if not TH.stop:
                if steps == 1 and re.match(r"HTTP (400|404|422)\b", err):   # find out why, in plain words
                    BUS.emit("notice", text=f"{pl.get('name')} refused the request ({err.splitlines()[0]}). Testing the model with a tiny message…")
                    err += "\n\n" + cp.diagnose(base, key, model)
                BUS.emit("error", where="planner", text=f"{pl.get('name')} ({model}): {err}")
                if steps == 1 and TH.history and TH.history[-1].get("role") == "user":
                    TH.history.pop()  # nothing happened: let the user just send it again
                TH.save_history()
                return None
        except (OSError, ValueError, AttributeError) as e:  # a closed stream after Stop lands here too
            if not TH.stop:
                BUS.emit("error", where="planner", text=f"{pl.get('name')} stream broke: {type(e).__name__}: {e}")
                TH.save_history()
                return None
        finally:
            for r in opened:
                if r in TH.streams:
                    TH.streams.remove(r)
        for i in (think_i if text_i is None else None, text_i):
            if i is not None:
                BUS.emit("claude_block_stop", msg=msg, index=i)
        ordered = [calls[k] for k in sorted(calls)]
        for sl in ordered:
            if sl["block"] is None:  # a call that never got a name still needs a card
                sl["block"], idx = idx, idx + 1
                BUS.emit("claude_block_start", msg=msg, index=sl["block"], kind="tool", name=sl["name"] or "tool", tool_id=sl["id"])
            BUS.emit("claude_block_stop", msg=msg, index=sl["block"])
        if usage:
            tin += int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
            tout += int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
        else:
            estimated = True
            tin += sum(len(str(m.get("content") or "")) for m in messages) // 4
            tout += (len(out_text) + len(think) + sum(len(sl["args"]) for sl in ordered)) // 4
        BUS.emit("claude_usage", msg=msg, output_tokens=tout)
        amsg: dict = {"role": "assistant", "content": out_text or None}
        if ordered and not TH.stop:
            amsg["tool_calls"] = [{"id": sl["id"], "type": "function",
                                   "function": {"name": sl["name"] or "tool", "arguments": sl["args"] or "{}"}} for sl in ordered]
        if out_text or amsg.get("tool_calls"):
            TH.history.append(amsg)
        blocks = [{"kind": "text", "text": out_text}] if out_text else []
        parsed = []
        for sl in ordered:
            try:
                args = json.loads(sl["args"] or "{}")
                if not isinstance(args, dict):
                    raise ValueError("arguments are not an object")
            except ValueError as e:
                args, bad = {}, f"error: the arguments were not valid JSON ({e}); send the call again"
            else:
                bad = ""
            files = []
            op = cp.TOOL_OP.get(sl["name"])
            if op and not bad:
                try:
                    files = [{"path": tools.rel(tools.path(args.get("path") or ".", must_exist=False)), "op": op}]
                except cp.ToolError:
                    files = []
            parsed.append((sl, args, bad))
            blocks.append({"kind": "tool", "id": sl["id"], "name": sl["name"], "input": args, "files": files})
        BUS.emit("claude_assistant", msg=msg, blocks=blocks)
        if TH.stop:
            break
        if not ordered:
            if nudges < 2 and reply_unfinished(out_text):
                # it said what it is about to do and stopped: keep it going in this turn (it still has what it read)
                nudges += 1
                BUS.emit("notice", text=f"{pl.get('name')} stopped mid-task (\"{out_text.strip()[-160:]}\"). "
                         "Telling it to keep going instead of coming back to you.")
                TH.history.append({"role": "user", "content": (
                    "[Token Orchestrator] You stopped mid-task. You cannot call tools any more in this turn, so do not "
                    "say what you will do next. Write the COMPLETE plan in your reply now from what you already know: "
                    "a line '# PLAN: <title>', then ## Goal, ## Files, ## Steps, ## Constraints, ## Acceptance check "
                    "(the project's build command, cmd syntax). End with HANDOFF: offload. The app saves it as PLAN.md."
                    if wrap_up else
                    "[Token Orchestrator] You stopped mid-task: you said what you will do but did not do it. Do it now: "
                    "call the tool. Only end a reply without a tool call when it ends with HANDOFF: offload, "
                    "HANDOFF: check, a question the user must answer, or the final report.")})
                continue
            final_text = out_text
            break
        for sl, args, bad in parsed:
            if TH.stop:
                break
            err = bool(bad)
            out, touched = bad, []
            if not bad:
                try:
                    out, touched = tools.run(sl["name"], args)
                except cp.ToolError as e:
                    out, err = f"error: {e}", True
                except Exception as e:  # report it to the model, keep going
                    out, err = f"error: {type(e).__name__}: {e}", True
            for f in touched:
                BUS.emit("file_touch", agent="claude", path=f["path"], op=f["op"], via=sl["name"])
            BUS.emit("tool_result", tool_id=sl["id"], is_error=err, text=out[:60000], size=len(out))
            TH.history.append({"role": "tool", "tool_call_id": sl["id"], "content": out[:16000]})
        TH.save_history()
    TH.save_history()
    if TH.stop:
        return None
    cost = (tin * float(pl.get("price_in") or 0) + tout * float(pl.get("price_out") or 0)) / 1e6
    BUS.emit("claude_result", is_error=False, subtype="success", text=final_text, cost=cost,
             duration_ms=int((time.time() - t0) * 1000), turns=steps, input_tokens=tin, output_tokens=tout,
             denials=[], estimated=estimated)
    return {"result": final_text}


def planner_turn(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    files = files or []
    return cloud_turn(text, project, source, files) if is_cloud() else claude_turn(text, project, source, files)


# ----------------------------------------------------------------- offload
LINE_TS = re.compile(r"^\s*\[(\d\d:\d\d:\d\d)(?: \+[\dms]+)?\]\s?(.*)$")
TOOL_LINE = re.compile(r"^\W{0,4}\s*(Read|Edit|Write|Patch|List|Glob|Grep|Bash)\b[\s:]+(.+)$")
GREP_IN = re.compile(r'^"(.*)" in (\S+)')


def opencode_exe() -> str:
    """The real opencode.exe when npm's wrapper is what PATH finds (so taskkill /T reaches the whole tree)."""
    w = shutil.which("opencode") or shutil.which("opencode.cmd") or ""
    if w.lower().endswith((".cmd", ".ps1")) or (w and not w.lower().endswith(".exe")):
        exe = Path(w).parent / "node_modules" / "opencode-ai" / "bin" / "opencode.exe"
        if exe.is_file():
            return str(exe)
    return w


def run_offload(project: str, run_no: int) -> tuple[int, str, str]:
    ps1 = CFG["offload_ps1"]
    if not Path(ps1).exists():
        BUS.emit("error", where="offload", text=f"offload.ps1 not found at {ps1}")
        return 2, "", ""
    lc = CFG["local"]
    BUS.emit("offload_start", run=run_no, project=project, coder=lc.get("name"), model=ll.model_id(lc))
    TH.offload_project = project
    if not local_online():   # the model server may have been closed since the app started
        BUS.emit("offload_line", kind="status", text=f"starting the local model ({LOCAL.describe(lc)})…")
        ok, detail = LOCAL.ensure(lc, lambda t: None, CFG.get("atomic_exe", ""), stop_flag=lambda: TH.stop)
        BUS.emit("offload_line", kind="status" if ok else "fail", text=detail)
    oc_path, oc_model = LOCAL.opencode_config(lc)
    cmd = ["powershell", "-NoProfile", "-File", ps1, "-Project", project,
           "-Model", oc_model, "-Api", ll.api_url(lc)]
    if lc["mode"] != "atomic":
        cmd.append("-NoAutostart")
    env = child_env()
    env["OPENCODE_CONFIG"] = str(oc_path)
    # live view: offload.ps1 attaches to the app's own `opencode serve`, whose event stream we follow
    tap = None
    if CFG.get("live_coder", True):
        url, err = OCSERVE.ensure(opencode_exe(), oc_path, env)
        if url:
            cmd += ["-Attach", url]
            tap = live_coder.LiveTap(url, project, BUS.emit)
        elif err:
            BUS.emit("offload_line", kind="status", text=f"live view off for this run ({err})")
    meter = live_coder.Meter(ll.api_url(lc), LOCAL.log_path if LOCAL.owned() else None, BUS.emit)
    try:
        p = subprocess.Popen(cmd, cwd=project, env=env, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except OSError as e:
        BUS.emit("error", where="offload", text=f"could not start offload.ps1: {e}")
        return 2, "", ""
    TH.procs.append(p)

    base = git_changed(project)
    stop_poll = threading.Event()

    def poll_git():
        seen = dict(base)
        while not stop_poll.wait(2.5):
            try:
                now = git_changed(project)
            except Exception:
                continue
            for f, h in now.items():
                if seen.get(f) != h:
                    seen[f] = h
                    BUS.emit("file_touch", agent="local", path=f, op="write", via="git")
    threading.Thread(target=poll_git, daemon=True).start()

    summary: list[str] = []
    in_summary = False
    for raw in p.stdout:
        line = ANSI_RE.sub("", raw.decode("utf-8", "replace")).rstrip()
        if not line.strip():
            continue
        if "=== OFFLOAD SUMMARY ===" in line:
            in_summary = True
        if in_summary:
            summary.append(line)
            BUS.emit("offload_line", kind="summary", text=line)
            continue
        m = LINE_TS.match(line)
        body = m.group(2) if m else line
        if not body.strip() or body.strip() == "System.Management.Automation.RemoteException":
            continue  # blank lines and PowerShell's native-stderr wrapper noise
        if "== agent:" in body:
            BUS.emit("offload_phase", phase="agent", label=body.split("== agent:", 1)[1].split("(")[0].strip())
        elif "== agent finished" in body:
            BUS.emit("offload_phase", phase="agent_done", label=body.split("finished:", 1)[-1].strip())
        elif "== check:" in body:
            BUS.emit("offload_phase", phase="check", label=body.split("== check:", 1)[1].strip())
        elif re.search(r"check (PASS|FAIL)", body):
            BUS.emit("offload_check", ok="PASS" in body, text=body.strip())
        elif body.strip().startswith("files touched so far:"):
            for f in body.split(":", 1)[1].split(","):
                if f.strip():
                    BUS.emit("file_touch", agent="local", path=f.strip(), op="write", via="offload")
            BUS.emit("offload_line", kind="status", text=body.strip())
        elif "still working on" in body or body.strip() == "no files touched yet" or body.strip().startswith("changed: "):
            BUS.emit("offload_line", kind="status", text=body.strip())
        else:
            kind = "agent" if m else "info"
            b = body.strip()
            tm = TOOL_LINE.match(b)
            if b.startswith("> thinks:"):
                kind = "think"
            elif b.startswith("> says:"):
                kind = "say"
            elif b.startswith("! "):
                kind = "fail"
            elif re.match(r"^      [-+] ", body):
                kind = "diff"
            elif tm:
                op = tm.group(1).lower()
                rest = tm.group(2).strip()
                kind = "edit" if op in ("edit", "write", "patch") else "read" if op == "read" else "tool"
                target, fop = "", ""
                if op in ("read", "edit", "write"):
                    target, fop = rest.split("  ")[0].strip(), ("read" if op == "read" else "write")
                elif op == "grep":
                    g = GREP_IN.match(rest)
                    target, fop = (g.group(2) if g else ""), "search"
                elif op == "list":
                    target, fop = rest.split("  ")[0].strip(), "search"
                if target and "FAILED" not in rest:
                    path = rel(project, str(Path(project) / target)) if target != "." else "."
                    BUS.emit("file_touch", agent="local", path=path, op=fop, via="opencode " + op)
            elif b.startswith("$ "):
                kind = "tool"
            BUS.emit("offload_line", kind=kind, text=body[:4000])
    p.wait()
    stop_poll.set()
    meter.stop()
    if tap:
        if TH.stop:
            tap.abort()   # killing the attached client does not stop the session inside opencode serve
        tap.stop()
    TH.offload_project = ""
    if p in TH.procs:
        TH.procs.remove(p)
    code = p.returncode
    tail = ""
    if code in (1, 3):
        log = read_text(Path(project) / "PLAN.log.md").splitlines()
        tail = "\n".join(log[-40:])
    BUS.emit("offload_done", run=run_no, code=code, meaning=OFFLOAD_EXIT.get(code, "unknown"),
             summary="\n".join(summary))
    return code, "\n".join(summary), tail


# ----------------------------------------------------------------- orchestration
def plan_check(plan_text: str) -> str:
    """The acceptance check exactly as offload.ps1 picks it: first non-empty line under '## Acceptance check'."""
    lines = plan_text.splitlines()
    for i, l in enumerate(lines):
        if re.match(r"^\s*##\s*Acceptance check", l, re.I):
            for t in (x.strip() for x in lines[i + 1:]):
                if t.startswith("##"):
                    break
                if not t or t.startswith("```"):
                    continue
                return t.strip("`")
    return ""


FINDSTR_RE = re.compile(r'(?i)\b(findstr(?:\.exe)?)((?:\s+/[A-Za-z]+(?::\S+)?)*)\s+"([^"]*\s[^"]*)"')


def fix_check(cmd: str) -> tuple[str, list[str]]:
    """Repair checks that pass whatever the code does. findstr "two words" finds EITHER word, so it passes on any
    file that has one of them: search for the phrase with findstr /C:"two words"."""
    notes = []

    def phrase(m: re.Match) -> str:
        if re.search(r"(?i)/C:", m.group(2)):
            return m.group(0)
        notes.append(f'findstr "{m.group(3)}" finds any ONE of those words, so it passed without the phrase: '
                     f'changed to findstr /C:"{m.group(3)}" (the whole phrase)')
        return f'{m.group(1)}{m.group(2)} /C:"{m.group(3)}"'
    return FINDSTR_RE.sub(phrase, cmd or ""), notes


def repair_plan_check(project: str) -> str:
    """Fix the acceptance check in PLAN.md in place (see fix_check); returns the check as it now stands."""
    plan = Path(project) / "PLAN.md"
    text = read_text(plan, 30000) if plan.exists() else ""
    cmd = plan_check(text)
    fixed, notes = fix_check(cmd)
    if notes and cmd in text:
        plan.write_text(text.replace(cmd, fixed, 1), encoding="utf-8")
        BUS.emit("notice", text="Fixed the acceptance check in PLAN.md: " + "; ".join(notes) + ".")
        BUS.emit("file_touch", agent="claude", path="PLAN.md", op="write", via="orchestrator")
        return fixed
    return cmd


def plan_files(plan_text: str) -> list[str]:
    """Code files the plan says to change: the first path on each line under '## Files' (notes, *.md, left out)."""
    out, on = [], False
    for line in plan_text.splitlines():
        if re.match(r"^\s*##\s*Files", line, re.I):
            on = True
            continue
        if on and line.lstrip().startswith("##"):
            break
        if on:
            m = re.search(r"[`\s(-]*([\w.\-]+(?:[/\\][\w.\-]+)*\.[A-Za-z0-9]{1,6})\b", line)
            if m and not m.group(1).lower().endswith((".md", ".txt")) and m.group(1) not in out:
                out.append(m.group(1).replace("\\", "/"))
    return out


def file_sigs(project: str, rels: list[str]) -> dict[str, str]:
    res = {}
    for r in rels:
        try:
            res[r] = hashlib.md5((Path(project) / r).read_bytes()).hexdigest()
        except OSError:
            res[r] = "missing"
    return res


def lint_check(cmd: str) -> list[str]:
    """Shell-syntax mistakes that make the check fail whatever the code does (it runs as cmd /c "<cmd>")."""
    if not cmd:
        return []
    probs = []
    ps = re.match(r"^\s*(powershell|pwsh)(\.exe)?\b", cmd, re.I)
    if ps and re.search(r"\s-(Command|c)\b", cmd, re.I):
        probs.append("it wraps the commands in powershell -Command; run through cmd /c the nested quotes break "
                     "(and PowerShell 5.1 has no '&&'). Write the commands in cmd syntax directly, or put PowerShell "
                     "code in a .ps1 file and call powershell -File")
    if re.search(r"(?:^|&&|\|\||;|-Command\s+\"?)\s*[A-Z_][A-Z0-9_]{2,}=[^\s&|;]+\s+[^\s&|;=]", cmd):
        probs.append("it sets a variable bash-style (NAME=value command); in cmd write: set NAME=value&& command")
    if not ps and re.search(r"\$env:|\$TMP\b|\$TEMP\b|\$HOME\b|\$\(|2>\$null|\|\s*Select-Object", cmd):
        probs.append("it uses bash or PowerShell variables/syntax ($TMP, $env:, 2>$null, ...); in cmd use %TEMP%")
    if re.search(r"(^|\s)(export|source)\s", cmd):
        probs.append("it uses bash commands (export/source)")
    if re.search(r"(?:--out(?:put)?|-o)[\s=]+\"?(?:%TEMP%|%TMP%|\$env:TEMP|\$TMP|\$TEMP|[A-Za-z]:\\Users\\[^\\]+\\AppData\\Local\\Temp)", cmd, re.I):
        probs.append("it writes the build output into the temp folder, so the project's real output file (the one "
                     "the user opens) is never updated; build to the real output path instead (usually the default)")
    parts = [x.strip().strip('"').lower() for x in re.split(r"&&|\|\||&|\||;", cmd) if x.strip()]
    look = ("findstr", "grep", "rg ", "rg.exe", "select-string", "type ", "find ", "more ", "echo ", "dir ", "cat ")
    if parts and all(x.startswith(look) or x in ("rg", "type", "dir") for x in parts):
        probs.append("it only looks for text in files, which proves nothing about the change; use the project's "
                     "build, compile or test command so the check shows the project still builds")
    return probs


def run_check(project: str, cmd: str, timeout: int = 900, title: str = "Build check") -> tuple[int, str]:
    """Run the acceptance check the way offload.ps1 does (cmd /c in the project root), without the local coder."""
    BUS.emit("check_start", cmd=cmd, title=title)
    t0 = time.time()
    try:
        # a raw command line, so cmd sees the check's own quotes as written (a list would escape them as \")
        p = subprocess.Popen(f'cmd /d /s /c "{cmd}"' if os.name == "nt" else ["sh", "-c", cmd], cwd=project,
                             env=child_env(), stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except OSError as e:
        BUS.emit("check_done", code=-1, ok=False, secs=0, text=str(e))
        return -1, f"could not start the check: {e}"
    TH.procs.append(p)
    lines: list[str] = []
    timer = threading.Timer(timeout, lambda: kill_tree(p))
    timer.start()
    try:
        for raw in p.stdout:
            line = ANSI_RE.sub("", raw.decode("utf-8", "replace")).rstrip()
            if not line.strip():
                continue
            lines.append(line)
            if len(lines) <= 400:
                BUS.emit("check_line", text=line[:400])
        code = p.wait()
    finally:
        timer.cancel()
        if p in TH.procs:
            TH.procs.remove(p)
    secs = round(time.time() - t0, 1)
    if time.time() - t0 >= timeout:
        lines.append(f"(stopped after {timeout}s)")
    tail = "\n".join(lines[-40:])[-4000:]
    BUS.emit("check_done", code=code, ok=code == 0, secs=secs, text=tail[-600:])
    return code, tail


def plan_sig(project: str) -> str | None:
    """Content hash of PLAN.md (None when there is none): tells whether the planner wrote a new plan."""
    try:
        return hashlib.md5((Path(project) / "PLAN.md").read_bytes()).hexdigest()
    except OSError:
        return None


PLAN_IN_REPLY = re.compile(r"(?ms)^[ \t]*#[ \t]*PLAN\b.*?(?=^\s*\**\s*HANDOFF:|\Z)")


def plan_from_reply(reply: str) -> str:
    """A complete plan the planner typed into its reply instead of writing PLAN.md ('' when there is none)."""
    m = PLAN_IN_REPLY.search(reply or "")
    if not m:
        return ""
    body = re.sub(r"(?m)^\s*```[a-z]*\s*$", "", m.group(0)).strip()
    return body + "\n" if re.search(r"(?mi)^\s*##\s*Acceptance check", body) and plan_check(body) else ""


def run_message(text: str, source: str = "user", files: list[dict] | None = None) -> None:
    project = TH.project
    TH.stop = False
    BUS.emit("run_start", project=project, text=text if source == "user" else "")
    try:
        build = project_build(project)
        git_ok = bool(build) and is_git(project)
        start_snap = git_changed(project) if git_ok else {}
        built_snap = None   # the files as they were when `build` last passed in this request
        run_t0 = time.time()
        built_tail = None   # output of the last passing run of `build` in this request
        plan_start = plan_sig(project)   # a handoff needs a PLAN.md written during this request
        plan_handed = None               # the plan the last offload run got (a re-plan must differ)
        stale_asked = False
        res = planner_turn(text, project, source, files)
        runs = checks = 0
        lint_asked = False
        while res and not TH.stop:
            reply = res.get("result") or ""
            plan = Path(project) / "PLAN.md"
            wants_offload, wants_check = bool(HANDOFF_RE.search(reply)), bool(CHECK_RE.search(reply))
            if not (wants_offload or wants_check) and "?" not in reply.strip()[-400:]:
                typed = plan_from_reply(reply)
                if typed:
                    plan.write_text(typed, encoding="utf-8")
                if typed and plan_sig(project) != plan_handed:
                    # a whole plan with the HANDOFF line forgotten: it is meant for the local coder, so send it
                    plan_start = None if plan_sig(project) == plan_start else plan_start
                    BUS.emit("notice", text="The planner wrote a full plan but forgot to end with HANDOFF: offload. "
                             "The app saved it as PLAN.md and is handing it to the local coder.")
                    BUS.emit("file_touch", agent="claude", path="PLAN.md", op="write", via="orchestrator")
                    wants_offload = True
                    reply += "\nHANDOFF: offload"
            if wants_offload or wants_check:
                sig = plan_sig(project)
                stale = sig is None or sig == plan_start or (wants_offload and sig == plan_handed)
                if stale:
                    typed = plan_from_reply(reply)
                    if typed:   # the plan is in the reply (often after the token budget took the tools away): save it
                        plan.write_text(typed, encoding="utf-8")
                        BUS.emit("notice", text="The planner typed its plan into the reply instead of saving it. "
                                 "The app saved it as PLAN.md before handing off.")
                        BUS.emit("file_touch", agent="claude", path="PLAN.md", op="write", via="orchestrator")
                    elif not stale_asked:
                        stale_asked = True
                        BUS.emit("notice", text="Not handed off: PLAN.md was not rewritten for this request, so the "
                                 "local coder would get the old plan. Asking the planner to write the new one.")
                        res = planner_turn("[Token Orchestrator] Not handed off: PLAN.md still holds the OLD plan (it was "
                                           "not rewritten during this request), so the local coder would redo old work. "
                                           "Write the plan for THIS request to PLAN.md with write_file (title, files, "
                                           "steps, constraints, ## Acceptance check), then end with "
                                           + ("HANDOFF: offload." if wants_offload else "HANDOFF: check."),
                                           project, "orchestrator")
                        continue
                    else:
                        BUS.emit("error", where="orchestrator", text="Not handed off: the planner still did not write a "
                                 "new PLAN.md for this request, and the old plan would redo old work. Ask again, or "
                                 "check PLAN.md yourself.")
                        break
            if CHECK_RE.search(reply) and not HANDOFF_RE.search(reply):
                # a small edit the planner made itself: the app runs the build check, no local coder, no tokens
                cmd = repair_plan_check(project) if plan.exists() else ""
                probs = lint_check(cmd) if cmd else ["PLAN.md has no line under ## Acceptance check"]
                if checks >= 3 or (probs and lint_asked):
                    BUS.emit("notice", text="Not running the check again: " + ("3 checks already ran for this request."
                             if checks >= 3 else "; ".join(probs)))
                    break
                if probs:
                    lint_asked = True
                    res = planner_turn("[Token Orchestrator] Not run: " + "; ".join(probs) + ". The check runs as "
                                       "cmd /c \"<check>\" in the project root on Windows. Write the project's build "
                                       "command under ## Acceptance check in PLAN.md (cmd syntax: set NAME=value&& cmd1 "
                                       "&& cmd2, %TEMP%, .venv\\Scripts\\python), then end with HANDOFF: check.",
                                       project, "orchestrator")
                    continue
                checks += 1
                code, tail = run_check(project, cmd)
                if TH.stop:
                    break
                if code == 0 and git_ok and " ".join(cmd.split()) == " ".join(build.split()):
                    built_snap = git_changed(project)
                    built_tail = tail
                ok = code == 0
                res = planner_turn(f"[Token Orchestrator] The app ran the acceptance check itself: {cmd}\n"
                                   f"Exit {code} ({'PASS' if ok else 'FAIL'}).\nLast lines of output:\n{tail or '(no output)'}\n\n"
                                   + ("It builds. Set \"Current task: none.\" in STATE.md and report to the user in two or "
                                      "three sentences. No other tool calls." if ok else
                                      f"Checks left for this request: {3 - checks}. Fix the cause with a small edit and end "
                                      "with HANDOFF: check again, or write a full plan and end with HANDOFF: offload, or "
                                      "report the problem to the user."), project, "orchestrator")
                continue
            if not HANDOFF_RE.search(reply):
                break
            if not plan.exists():
                res = planner_turn("[Token Orchestrator] You asked for a handoff but PLAN.md does not exist "
                                  "in the project root. Write it first, then end with HANDOFF: offload.",
                                  project, "orchestrator")
                continue
            if runs >= CFG["max_offload_runs"]:
                BUS.emit("notice", text=f"Offload limit reached ({runs} runs). Not running again.")
                res = planner_turn(f"[Token Orchestrator] Refused: {runs} offload runs already happened for this "
                                  "request. Fix it directly with small edits, or report the problem to the user.",
                                  project, "orchestrator")
                continue
            probs = lint_check(repair_plan_check(project))
            if probs and not lint_asked:   # catch a check that can never pass before spending a local run on it
                lint_asked = True
                BUS.emit("notice", text="Not handed off yet: the acceptance check in PLAN.md cannot run as written ("
                         + "; ".join(probs) + "). Asking the planner to fix it.")
                res = planner_turn("[Token Orchestrator] Not handed off: the acceptance check in PLAN.md cannot run "
                                   "as written. offload.ps1 runs it as cmd /c \"<check>\" in the project root on "
                                   "Windows. Problems: " + "; ".join(probs) + ". Rewrite the line under "
                                   "## Acceptance check in cmd syntax (set NAME=value&& cmd1 && cmd2, %TEMP%, "
                                   ".venv\\Scripts\\python), keep the rest of the plan, then end with HANDOFF: offload.",
                                   project, "orchestrator")
                continue
            runs += 1
            plan_handed = plan_sig(project)
            plan_text = read_text(plan, 30000)
            want = plan_files(plan_text)
            before = file_sigs(project, want)
            BUS.emit("handoff", run=runs, plan=plan_text)
            code, summary, tail = run_offload(project, runs)
            if TH.stop:
                break
            after = file_sigs(project, want)
            untouched = [f for f in want if before[f] == after[f]]
            left = CFG["max_offload_runs"] - runs
            msg = (f"[Token Orchestrator] offload.ps1 run {runs} finished with exit {code} "
                   f"({OFFLOAD_EXIT.get(code, 'unknown')}).\n\nSummary:\n{summary or '(no summary printed)'}\n")
            if untouched:
                # a passing check is no proof: the plan's own files show whether the work was done
                BUS.emit("error", where="offload", text=(
                    f"{CFG['local'].get('name') or 'The local coder'} did not change "
                    + ", ".join(untouched) + f" ({len(untouched)} of the {len(want)} code files the plan lists). "
                    "The plan is not finished, whatever the check said. The planner is told to finish it."))
                msg += ("\nNOT DONE: the local coder made NO change to these files the plan lists: "
                        + ", ".join(untouched) + ". The acceptance check passing does not prove the feature is "
                        "there. Do not report this as done. Finish it: make the missing changes yourself if they "
                        "are small, or write a new PLAN.md for just the missing part and end with HANDOFF: offload. "
                        "Make the check prove the feature (findstr /C:\"exact phrase\" for a phrase).\n")
            if tail:
                msg += f"\nTail of PLAN.log.md:\n{tail}\n"
            msg += (f"\nOffload runs left for this request: {left}. "
                    + ("If it failed, re-plan once (rewrite PLAN.md, end with HANDOFF: offload) or fix directly. "
                       if left > 0 else "No runs left: fix directly with small edits or report. ")
                    + "Then report to the user: what changed, the check result, and any decision needed.")
            res = planner_turn(msg, project, "orchestrator")
        # the project's output is always rebuilt after code changed, whatever check the planner chose
        if git_ok and not TH.stop:
            now = git_changed(project)
            changed = code_changed(start_snap, now)
            if changed and (built_snap is None or code_changed(built_snap, now)):
                BUS.emit("notice", text=f"Code changed in this request ({', '.join(changed)}). Running the project's "
                         f"build so its output is up to date: {build}")
                code, tail = run_check(project, build, title="Build after changes")
                if code != 0:
                    built_tail = None   # the output on disk is not from the final code
                    if not TH.stop:
                        BUS.emit("error", where="build", text=f"The build after changes failed (exit {code}): {build}\n\n{tail}")
                elif code == 0:
                    built_tail = tail
            if built_tail is not None and not TH.stop:   # the final build passed: show the file it made
                announce_output(project, build, built_tail, run_t0)
    except Exception as e:  # surface, never die silently
        BUS.emit("error", where="orchestrator", text=f"{type(e).__name__}: {e}")
    finally:
        with TH.lock:
            TH.busy = False
        BUS.emit("run_end", stopped=TH.stop)


# ----------------------------------------------------------------- demo (simulated run)
def run_demo() -> None:
    """Plays a fake run so the UI can be seen without spending tokens."""
    S = lambda s: (time.sleep(s) if not TH.stop else None)
    proj = TH.project
    E = BUS.emit
    try:
        E("run_start", project=proj, text="(demo) Add a dark-mode toggle to the viewer", demo=True)
        E("claude_turn_start", source="user", text="(demo) Add a dark-mode toggle to the viewer", resume=False, demo=True)
        S(0.8)
        E("claude_init", session_id="demo", model=f"{planner_info()['name']} (simulated)", cwd=proj, tools=12, permission="default")
        E("claude_msg_start", msg="d1")
        E("claude_block_start", msg="d1", index=0, kind="thinking")
        for w in "The user wants a dark-mode toggle. Read Brain.md first, then find the header in build.py.".split(" "):
            E("claude_delta", msg="d1", index=0, kind="thinking", text=w + " "); S(0.05)
        E("claude_block_stop", msg="d1", index=0)
        for i, (name, inp, out) in enumerate([
            ("Read", {"file_path": f"{proj}\\Brain.md"}, "# Brain (read first; keep short)\n..."),
            ("Read", {"file_path": f"{proj}\\STATE.md"}, "# State\nBuilt: parser, analysis, viewer"),
            ("Grep", {"pattern": "Stratbook", "path": f"{proj}\\services\\viewer"}, "services/viewer/build.py:812"),
        ]):
            tid = f"dt{i}"
            E("claude_block_start", msg="d1", index=i + 1, kind="tool", name=name, tool_id=tid)
            files = tool_files(name, inp, proj)
            E("claude_assistant", msg="d1", blocks=[{"kind": "tool", "id": tid, "name": name, "input": inp, "files": files}])
            for f in files:
                E("file_touch", agent="claude", path=f["path"], op=f["op"], via=name)
            S(0.9)
            E("tool_result", tool_id=tid, is_error=False, text=out, size=len(out))
            S(0.4)
        plan = ("# PLAN: Dark-mode toggle\n\n## Goal\nAdd a toggle that switches the viewer to a dark theme.\n\n"
                "## Files\n- services/viewer/build.py  (edit: header HTML, CSS, JS)\n\n## Steps\n"
                "1. Add a `#themeToggle` button next to the version label.\n2. Add `body.dark` CSS variables.\n"
                "3. Toggle the class on click and save it in localStorage.\n\n## Constraints\n- `_HTML` stays a raw string.\n\n"
                "## Acceptance check\n`.venv\\Scripts\\python scripts\\check_viewer.py --expect \"themeToggle\"`")
        tid = "dtw"
        E("claude_block_start", msg="d1", index=9, kind="tool", name="Write", tool_id=tid)
        E("claude_assistant", msg="d1", blocks=[{"kind": "tool", "id": tid, "name": "Write",
                                                 "input": {"file_path": f"{proj}\\PLAN.md", "content": plan},
                                                 "files": [{"path": "PLAN.md", "op": "write"}]}])
        E("file_touch", agent="claude", path="PLAN.md", op="write", via="Write")
        S(0.8)
        E("tool_result", tool_id=tid, is_error=False, text="File written", size=12)
        E("claude_block_start", msg="d1", index=10, kind="text")
        for w in "Plan written: one file, three steps, checked with check_viewer --expect themeToggle.\n\nHANDOFF: offload".split(" "):
            E("claude_delta", msg="d1", index=10, kind="text", text=w + " "); S(0.06)
        E("claude_result", is_error=False, subtype="success", text="HANDOFF: offload", cost=0.0, duration_ms=9000,
          turns=5, input_tokens=18200, output_tokens=640, denials=[], demo=True)
        S(0.6)
        E("handoff", run=1, plan=plan)
        E("offload_start", run=1, project=proj)
        E("offload_phase", phase="agent", label="execute")
        for l in ["> build · AtomicChat/Inkling-2-Mini (simulated)", "Reading PLAN.md", "| Read     Brain.md",
                  "| Read     services/viewer/build.py", "Found the header near the version label.",
                  "| Edit     services/viewer/build.py", "Added #themeToggle button and body.dark variables.",
                  "| Edit     Brain.md", "| Edit     STATE.md"]:
            tm = TOOL_LINE.match(l)
            kind = "edit" if "Edit" in l else ("tool" if tm else "agent")
            E("offload_line", kind=kind, text=l)
            if tm:
                E("file_touch", agent="local", path=tm.group(2).strip(), op="read" if tm.group(1) == "Read" else "write", via="opencode")
            S(0.9)
        E("brain_update", file="Brain.md", kind="project", lines=48,
          added=["- Dark-mode toggle (#themeToggle, body.dark) (PLAN.md); check_viewer OK"], added_count=1, removed=0)
        E("brain_update", file="STATE.md", kind="project", lines=22,
          added=["- Dark-mode toggle (PLAN.md): build.py header + CSS + JS; check_viewer OK"], added_count=1, removed=0)
        E("offload_phase", phase="agent_done", label="execute")
        E("offload_phase", phase="check", label='.venv\\Scripts\\python scripts\\check_viewer.py --expect "themeToggle"')
        S(1.5)
        E("offload_check", ok=True, text="check PASS in 4s")
        for l in ["=== OFFLOAD SUMMARY ===", "Changes: YES", " services/viewer/build.py | 24 +++++", " Brain.md | 1 +",
                  "Check: PASS after 1 attempt(s)", "Time: 212s"]:
            E("offload_line", kind="summary", text=l)
        E("offload_done", run=1, code=0, meaning="ok", summary="Changes: YES\nCheck: PASS")
        E("claude_turn_start", source="orchestrator", text="[Token Orchestrator] offload.ps1 run 1 finished with exit 0 (ok).", resume=True, demo=True)
        S(0.6)
        E("claude_msg_start", msg="d2")
        E("claude_block_start", msg="d2", index=0, kind="text")
        for w in ("Done. Inkling added the **dark-mode toggle** in `services/viewer/build.py` (+24 lines) "
                  "and logged it in Brain.md and STATE.md. Check: PASS on the first attempt. Nothing needs your decision.").split(" "):
            E("claude_delta", msg="d2", index=0, kind="text", text=w + " "); S(0.05)
        E("claude_result", is_error=False, subtype="success", text="Done.", cost=0.0, duration_ms=3000,
          turns=1, input_tokens=19400, output_tokens=120, denials=[], demo=True)
    finally:
        with TH.lock:
            TH.busy = False
        E("run_end", stopped=TH.stop, demo=True)


# ----------------------------------------------------------------- boot
class Boot:
    """Starts and checks everything the pipeline needs when the app opens."""

    ITEMS = [("server", "Orchestrator server"), ("planner", "Planner"),
             ("atomic", "Local coder"), ("opencode", "OpenCode · coder runtime"),
             ("offload", "offload.ps1 · handoff script"), ("project", "Project folder")]

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.running = False
        self.items = {k: {"id": k, "label": l, "status": "pending", "detail": ""} for k, l in self.ITEMS}

    def set(self, key: str, status: str, detail: str = "") -> None:
        with self.lock:
            self.items[key].update(status=status, detail=detail)

    def snapshot(self) -> dict:
        with self.lock:
            items = [dict(v) for v in self.items.values()]
        done = all(i["status"] in ("ok", "warn", "fail") for i in items)
        return {"running": self.running, "done": done, "items": items,
                "ok": done and all(i["status"] == "ok" for i in items)}

    def start(self) -> bool:
        with self.lock:
            if self.running:
                return False
            self.running = True
            for v in self.items.values():
                v.update(status="pending", detail="")
            self.items["planner"]["label"] = planner_label()
            self.items["atomic"]["label"] = local_label()
        threading.Thread(target=self.run, daemon=True, name="boot").start()
        return True

    def run(self) -> None:
        try:
            self.set("server", "ok", "listening on 127.0.0.1")
            jobs = [threading.Thread(target=f, daemon=True) for f in
                    (self.check_planner, self.check_atomic, self.check_opencode, self.check_offload, self.check_project)]
            for j in jobs:
                j.start()
            for j in jobs:
                j.join()
        finally:
            with self.lock:
                self.running = False
            snap = self.snapshot()
            bad = [i["label"] for i in snap["items"] if i["status"] != "ok"]
            print("boot:", "all systems online" if not bad else "needs attention: " + ", ".join(bad), flush=True)

    def check_planner(self) -> None:
        with self.lock:
            self.items["planner"]["label"] = planner_label()
        return self.check_cloud() if is_cloud() else self.check_claude()

    def check_cloud(self) -> None:
        pl = CFG["planner"]
        base, model = planner_base(pl), pl.get("model") or ""
        key, src = planner_key(pl)
        if not base or not model:
            return self.set("planner", "fail", "set the base URL and model in Settings (gear button)")
        if not key and pl.get("preset") != "custom":
            return self.set("planner", "fail", "no API key: add one in Settings (gear button)")
        self.set("planner", "working", f"contacting {base}…")
        try:
            models = cp.list_models(base, key)
        except cp.ApiError as e:
            msg = str(e)
            if msg.startswith(("HTTP 401", "HTTP 403")):
                return self.set("planner", "fail", "the API key was rejected: " + msg)
            if msg.startswith("HTTP"):
                return self.set("planner", "warn", f"reachable, but the model list failed ({msg}); use Test in Settings")
            return self.set("planner", "fail", msg)
        if models and model not in models:
            return self.set("planner", "warn", f"{model} is not in this provider's model list; check the name in Settings")
        self.set("planner", "ok", f"{model} · key {src or 'not needed'}")

    def check_claude(self) -> None:
        exe = CFG["claude_exe"]
        if not Path(exe).exists():
            return self.set("planner", "fail", f"claude.exe not found at {exe}")
        self.set("planner", "working", "checking sign-in…")
        try:
            r = subprocess.run([exe, "auth", "status"], capture_output=True, text=True, encoding="utf-8",
                               errors="replace", env=child_env(), timeout=40,
                               creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            out = r.stdout
            info = json.loads(out[out.index("{"): out.rindex("}") + 1])
        except Exception as e:
            return self.set("planner", "warn", f"could not read sign-in status ({type(e).__name__})")
        if info.get("loggedIn"):
            plan = info.get("subscriptionType") or info.get("authMethod") or ""
            self.set("planner", "ok", f"signed in{(' · ' + plan) if plan else ''}")
        else:
            self.set("planner", "fail", "not signed in: open a terminal, run claude, then /login")

    def check_atomic(self) -> None:
        lc = CFG["local"]
        with self.lock:
            self.items["atomic"]["label"] = local_label()
        self.set("atomic", "working", f"checking {ll.api_url(lc)}…")
        ok, detail = LOCAL.ensure(lc, lambda t: self.set("atomic", "working", t), CFG.get("atomic_exe", ""))
        if not ok:
            return self.set("atomic", "fail", detail)
        have = ll.list_models(ll.api_url(lc))
        want = ll.model_id(lc)
        if lc["mode"] != "llama" and want and have and want not in have:
            return self.set("atomic", "warn", f"the server is up, but {want.split('/')[-1]} is not loaded (have: "
                            + ", ".join(m.split('/')[-1] for m in have)[:120] + "); pick one in Settings > Local coder")
        self.set("atomic", "ok", detail)

    def check_opencode(self) -> None:
        path = opencode_exe()
        if not path:
            return self.set("opencode", "fail", "opencode is not on PATH")
        self.set("opencode", "ok", path)
        if CFG.get("live_coder", True):   # warm up the live-view server so the first run streams at once
            def warm():
                try:
                    oc_path, _ = LOCAL.opencode_config(CFG["local"])
                    env = child_env()
                    OCSERVE.ensure(path, oc_path, env)
                except Exception:
                    pass
            threading.Thread(target=warm, daemon=True).start()

    def check_offload(self) -> None:
        p = Path(CFG["offload_ps1"])
        self.set("offload", "ok", str(p)) if p.exists() else self.set("offload", "fail", f"missing: {p}")

    def check_project(self) -> None:
        p = TH.project
        if not p or not Path(p).is_dir():
            return self.set("project", "fail", "no project folder selected")
        if not is_git(p):
            return self.set("project", "warn", f"{Path(p).name} is not a git repo (offload needs git init)")
        bs = brain_status(p)
        if bs["missing"]:
            return self.set("project", "warn", f"{Path(p).name}: no {' / '.join(bs['missing'])} yet (the app offers to create them)")
        self.set("project", "ok", Path(p).name)


BOOT = Boot()


# ----------------------------------------------------------------- http
class Handler(BaseHTTPRequestHandler):
    server_version = "TokenOrchestrator/1"

    def log_message(self, fmt, *args):  # quiet
        pass

    def _host_ok(self) -> bool:
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("127.0.0.1", "localhost"):
            return False
        origin = self.headers.get("Origin")
        if origin and urlparse(origin).hostname not in ("127.0.0.1", "localhost"):
            return False
        return True

    def _json(self, obj, code=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self._host_ok():
            return self._json({"error": "forbidden"}, 403)
        u = urlparse(self.path)
        if u.path == "/api/events":
            return self.sse(u)
        if u.path == "/api/state":
            return self._json(self.state())
        if u.path == "/api/brain":
            return self._json({"files": BRAIN.snapshot()})
        if u.path == "/api/planner":
            return self._json({**planner_info(), "presets": cp.PRESETS,
                               "project": TH.project, "build_after": project_build(TH.project)})
        if u.path == "/api/outside":
            return self._json(OUTSIDE.snapshot())
        if u.path == "/api/local":
            return self._json({**local_info(), "detected_servers": ll.find_llama_servers(),
                               "detected_models": ll.find_models(), "default_args": ll.DEFAULT_ARGS})
        if u.path == "/api/context":
            if not TH.project or not Path(TH.project).is_dir():
                return self._json({"items": [], "tokens": 0})
            pack = context_pack(TH.project, "cloud" if is_cloud() else "claude")
            return self._json({k: v for k, v in pack.items() if k != "text"})
        if u.path == "/api/brain_status":
            return self._json(brain_status(TH.project))
        if u.path.startswith("/api/upload/"):
            return self.serve_upload(u.path)
        if u.path == "/api/plan":
            return self._json({"text": read_text(Path(TH.project) / "PLAN.md", 30000) if TH.project else ""})
        path = "index.html" if u.path in ("/", "") else u.path.lstrip("/")
        f = (STATIC / path).resolve()
        if STATIC.resolve() not in f.parents or not f.is_file():
            return self._json({"error": "not found"}, 404)
        data = f.read_bytes()
        if path == "index.html":
            data = personalize_page(data.decode("utf-8")).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", (mimetypes.guess_type(f.name)[0] or "application/octet-stream")
                         + ("; charset=utf-8" if f.suffix in (".html", ".js", ".css") else ""))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def upload(self, n: int):
        """Raw file body; name in X-Filename (URI-encoded)."""
        if n <= 0:
            return self._json({"error": "empty file"}, 400)
        if n > up.MAX_FILE:
            self.rfile.read(n)   # drain so the browser gets the answer
            return self._json({"error": f"too big (the limit is {up.MAX_FILE // 1048576} MB a file)"}, 413)
        from urllib.parse import unquote
        name = unquote(self.headers.get("X-Filename") or "file")
        data = self.rfile.read(n)
        try:
            return self._json(UP.save(name, self.headers.get("Content-Type") or "", data))
        except up.UploadError as e:
            return self._json({"error": str(e)}, 400)
        except OSError as e:
            return self._json({"error": f"could not save: {e}"}, 500)

    def serve_upload(self, path: str):
        parts = path.split("/")          # /api/upload/<id>/<name>
        m = UP.get(parts[3]) if len(parts) >= 4 else None
        if not m or not Path(m["path"]).is_file():
            return self._json({"error": "not found"}, 404)
        data = Path(m["path"]).read_bytes()
        self.send_response(200)
        # only plain raster images are shown inline; anything else downloads (never runs as a page here)
        inline = m["type"] in up.IMAGE_TYPES
        self.send_header("Content-Type", m["type"] if inline else "application/octet-stream")
        if not inline:
            from urllib.parse import quote
            self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(m['name'])}")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "private, max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def state(self) -> dict:
        return {"busy": TH.busy, "project": TH.project, "projects": CFG["projects"],
                "session_id": TH.session_id, "seq": BUS.seq, "atomic": local_online(), "local": local_info(),
                "claude_exe": Path(CFG["claude_exe"]).exists(), "offload": Path(CFG["offload_ps1"]).exists(),
                "max_offload_runs": CFG["max_offload_runs"], "boot": BOOT.snapshot(), "planner": planner_info()}

    def sse(self, u):
        qs = parse_qs(u.query)
        since = int(self.headers.get("Last-Event-ID") or qs.get("since", ["0"])[0] or 0)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "keep-alive")
        self.end_headers()
        try:
            # replay what the client missed, then tell it live events start now
            backlog = [e for e in BUS.events if e["seq"] > since]
            for e in backlog:
                self.wfile.write(f"id: {e['seq']}\ndata: {json.dumps(e, ensure_ascii=False)}\n\n".encode("utf-8"))
            if backlog:
                since = backlog[-1]["seq"]
            self.wfile.write(b"event: caught_up\ndata: {}\n\n")
            self.wfile.flush()
            while True:
                evs = BUS.after(since, 15)
                if not evs:
                    self.wfile.write(b": ping\n\n")
                for e in evs:
                    self.wfile.write(f"id: {e['seq']}\ndata: {json.dumps(e, ensure_ascii=False)}\n\n".encode("utf-8"))
                    since = e["seq"]
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return

    def do_POST(self):
        if not self._host_ok() or self.headers.get("X-Token-Orchestrator") != "1":
            return self._json({"error": "forbidden"}, 403)
        n = int(self.headers.get("Content-Length") or 0)
        if urlparse(self.path).path == "/api/upload":
            return self.upload(n)
        try:
            body = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            return self._json({"error": "bad json"}, 400)
        u = urlparse(self.path).path
        if u == "/api/send":
            text = (body.get("text") or "").strip()
            try:
                files = UP.resolve(body.get("files"))
            except up.UploadError as e:
                return self._json({"error": str(e)}, 400)
            if not text and files:
                text = "Have a look at the attached file" + ("s." if len(files) > 1 else ".")
            if not text:
                return self._json({"error": "empty message"}, 400)
            if not TH.project or not Path(TH.project).is_dir():
                return self._json({"error": "pick a project folder first"}, 400)
            with TH.lock:
                if TH.busy:
                    return self._json({"error": "a run is already going"}, 409)
                TH.busy = True
            threading.Thread(target=run_message, args=(text, "user", files), daemon=True).start()
            return self._json({"ok": True})
        if u == "/api/brain_init":
            if not TH.project or not Path(TH.project).is_dir():
                return self._json({"error": "pick a project folder first"}, 400)
            bs = brain_status(TH.project)
            wanted = [f for f in (body.get("files") or bs["missing"] + bs["optional"])
                      if f in bs["missing"] + bs["optional"]]
            if not wanted:
                return self._json({"error": "none of those brain files are missing"}, 400)
            with TH.lock:
                if TH.busy:
                    return self._json({"error": "a run is already going"}, 409)
                TH.busy = True
            BUS.emit("brain_init", files=wanted, planner=planner_label())
            threading.Thread(target=run_message, args=(brain_init_prompt(wanted), "orchestrator"), daemon=True).start()
            return self._json({"ok": True, "files": wanted})
        if u == "/api/demo":
            with TH.lock:
                if TH.busy:
                    return self._json({"error": "a run is already going"}, 409)
                TH.busy = True
            TH.stop = False
            threading.Thread(target=run_demo, daemon=True).start()
            return self._json({"ok": True})
        if u == "/api/boot":
            return self._json({"ok": BOOT.start()})
        if u == "/api/open_output":
            f = str(body.get("path") or "")
            if f not in TH.outputs or not Path(f).is_file():
                return self._json({"error": "not a file this app built"}, 400)
            try:
                if os.name == "nt":
                    os.startfile(f)   # the user's default app for it (a browser for .html)
                else:
                    subprocess.Popen(["xdg-open", f])
            except OSError as e:
                return self._json({"error": str(e)}, 400)
            return self._json({"ok": True})
        if u == "/api/project_build":
            proj = body.get("project") or TH.project
            if not proj or not Path(proj).is_dir():
                return self._json({"error": "pick a project folder first"}, 400)
            cmd = (body.get("cmd") or "").strip()
            key = os.path.normcase(os.path.normpath(proj))
            ba = {k: v for k, v in (CFG.get("build_after") or {}).items() if os.path.normcase(os.path.normpath(k)) != key}
            if cmd:
                ba[proj] = cmd
            CFG["build_after"] = ba
            save_config()
            return self._json({"ok": True, "build_after": cmd})
        if u == "/api/stop":
            TH.stop = True
            for p in list(TH.procs):
                kill_tree(p)
            for r in list(TH.streams):
                try:
                    r.close()
                except Exception:
                    pass
            BUS.emit("notice", text="Stopped by you.")
            return self._json({"ok": True})
        if u == "/api/new_thread":
            if TH.busy:
                return self._json({"error": "stop the run first"}, 409)
            TH.forget()
            BUS.reset()
            BUS.emit("project", path=TH.project, git=is_git(TH.project) if TH.project else False)
            BRAIN.project = None  # re-snapshot
            return self._json({"ok": True})
        if u == "/api/project":
            path = (body.get("path") or "").strip().strip('"')
            if not path or not Path(path).is_dir():
                return self._json({"error": f"not a folder: {path}"}, 400)
            if TH.busy:
                return self._json({"error": "stop the run first"}, 409)
            path = str(Path(path).resolve())
            if path not in CFG["projects"]:
                CFG["projects"].insert(0, path)
                save_config()
            if path != TH.project:
                TH.project = path
                threading.Thread(target=BOOT.check_project, daemon=True).start()
                TH.forget()  # planner conversations are tied to a folder
                BUS.reset()
                BUS.emit("project", path=path, git=is_git(path))
                BRAIN.project = None
            return self._json({"ok": True, "git": is_git(path)})
        if u == "/api/outside":
            OUTSIDE.enabled = CFG["watch_outside"] = bool(body.get("enabled"))
            save_config()
            if not OUTSIDE.enabled:
                with OUTSIDE.lock:
                    OUTSIDE.sessions.clear()
                    OUTSIDE.offloads.clear()
            else:
                OUTSIDE._last_scan = 0
            BUS.emit("ext_reset", persist=False, enabled=OUTSIDE.enabled)
            return self._json({"ok": True, "enabled": OUTSIDE.enabled})
        if u == "/api/planner":
            return self.save_planner(body)
        if u == "/api/local":
            return self.save_local(body)
        if u == "/api/local/test":
            c = ll.normalize({**CFG["local"], **self.local_draft(body)})
            api = ll.api_url(c)
            have = ll.list_models(api)
            if not have:
                return self._json({"error": f"nothing answers at {api}" + (" (Save starts llama-server)" if c["mode"] == "llama" else "")}, 400)
            t0 = time.time()
            try:
                reply = ll.chat(api, ll.model_id(c) if ll.model_id(c) in have or c["mode"] == "llama" else have[0],
                                "Reply with the single word OK.")
            except Exception as e:
                return self._json({"error": f"{type(e).__name__}: {e}"}, 400)
            return self._json({"ok": True, "reply": reply[:200] or "(empty reply)", "models": have,
                               "ms": int((time.time() - t0) * 1000)})
        if u == "/api/planner/test":
            return self.test_planner(body)
        if u == "/api/planner/models":
            pl = self.draft(body)
            key = (body.get("api_key") or "").strip() or planner_key(pl)[0]
            base = planner_base(pl)
            try:
                prov, cat = cp.model_catalog(base, key)
            except cp.ApiError as e:
                return self._json({"error": str(e)}, 400)
            for m in cat:
                m["check"] = MODEL_CHECKS.get(base, m["id"])
            return self._json({"models": [m["id"] for m in cat], "catalog": cat, "provider": prov,
                               "free_note": cp.FREE_NOTE.get(prov, "")})
        if u == "/api/planner/probe":
            # one tiny request with this app's tools: does this model take the app's requests? (cached)
            pl = self.draft(body)
            key = (body.get("api_key") or "").strip() or planner_key(pl)[0]
            base, model = planner_base(pl), (body.get("model") or "").strip()
            if not base or not model:
                return self._json({"error": "base URL and model needed"}, 400)
            t0 = time.time()
            try:
                reply = cp.tool_chat(base, key, model, timeout=45)
                res = {"ok": True, "ms": int((time.time() - t0) * 1000), "reply": reply[:80]}
            except cp.ApiError as e:
                err = str(e)
                if "429" in err.split("\n", 1)[0] or "rate limit" in err.lower():
                    return self._json({"ok": None, "busy": True, "error": err.split("\n", 1)[0][:300]})
                res = {"ok": False, "error": err.split("\n", 1)[0][:300]}
            except Exception as e:   # timeout, connection reset
                res = {"ok": False, "error": f"{type(e).__name__}: {e}"[:300]}
            MODEL_CHECKS.put(base, model, res)
            return self._json(res)
        return self._json({"error": "not found"}, 404)

    @staticmethod
    def draft(body: dict) -> dict:
        """Planner settings from the Settings form, on top of the saved ones."""
        pl = dict(CFG["planner"])
        for k in ("kind", "preset", "name", "color", "base_url", "model", "key_env"):
            if isinstance(body.get(k), str):
                pl[k] = body[k].strip()
        for k in ("price_in", "price_out", "temperature"):
            if k in body:
                try:
                    pl[k] = None if body[k] in (None, "") else float(body[k])
                except (TypeError, ValueError):
                    pass
        if pl.get("kind") not in ("claude", "cloud"):
            pl["kind"] = "claude"
        if pl.get("preset") not in cp.PRESETS:
            pl["preset"] = "custom"
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", pl.get("color") or ""):
            pl["color"] = "#ff8a4c" if pl["kind"] == "claude" else cp.PRESETS[pl["preset"]]["color"]
        pl["name"] = (pl.get("name") or ("Claude" if pl["kind"] == "claude" else cp.PRESETS[pl["preset"]]["name"]))[:24]
        return pl

    @staticmethod
    def stop_run(wait: float = 10) -> bool:
        """Stop the running request (if any) and wait for it to wind down."""
        if not TH.busy:
            return True
        TH.stop = True
        for p in list(TH.procs):
            kill_tree(p)
        for r in list(TH.streams):
            try:
                r.close()
            except Exception:
                pass
        t0 = time.time()
        while TH.busy and time.time() - t0 < wait:
            time.sleep(0.1)
        return not TH.busy

    LOCAL_KEYS = ("mode", "name", "color", "api", "model", "llama_server", "gguf")

    @staticmethod
    def local_draft(body: dict) -> dict:
        d = {k: body[k].strip() for k in Handler.LOCAL_KEYS if isinstance(body.get(k), str)}
        for k in ("port", "context"):
            if k in body:
                try:
                    d[k] = int(body[k]) if str(body[k]).strip() else 0
                except (TypeError, ValueError):
                    pass
        if isinstance(body.get("args"), str):
            import shlex
            try:
                d["args"] = shlex.split(body["args"], posix=False) if body["args"].strip() else list(ll.DEFAULT_ARGS)
            except ValueError:
                pass
        if d.get("color") and not re.fullmatch(r"#[0-9a-fA-F]{6}", d["color"]):
            d.pop("color")
        if "name" in d:
            d["name"] = d["name"][:24] or "Local"
        return d

    def save_local(self, body: dict):
        if TH.busy and not self.stop_run():
            return self._json({"error": "the running request did not stop; try again"}, 409)
        old = dict(CFG["local"])
        new = ll.normalize({**old, **self.local_draft(body)})
        if new["mode"] == "llama" and not new.get("gguf"):
            return self._json({"error": "pick a .gguf model file"}, 400)
        CFG["local"] = new
        save_config()
        restart = any(old.get(k) != new.get(k) for k in ("mode", "gguf", "llama_server", "port", "args", "context", "model"))
        if restart and LOCAL.owned():
            LOCAL.stop()   # the old server; boot starts the new one
        BUS.emit("local", **local_info(), restarted=restart)
        threading.Thread(target=BOOT.check_atomic, daemon=True).start()
        return self._json({"ok": True, "local": local_info()})

    def save_planner(self, body: dict):
        if TH.busy and not self.stop_run():
            return self._json({"error": "the running request did not stop; try again"}, 409)
        old = dict(CFG["planner"])
        pl = self.draft(body)
        if pl["kind"] == "cloud" and not (planner_base(pl) and pl.get("model")):
            return self._json({"error": "a cloud planner needs a base URL and a model"}, 400)
        if body.get("clear_key"):
            save_secret(pl["preset"], None)
        elif (body.get("api_key") or "").strip():
            save_secret(pl["preset"], body["api_key"].strip())
        old_cm = CFG.get("claude_model") or ""
        if isinstance(body.get("claude_model"), str):
            CFG["claude_model"] = body["claude_model"].strip()
        CFG["planner"] = pl
        save_config()
        changed = any(old.get(k) != pl.get(k) for k in ("kind", "preset", "base_url", "model")) \
            or (pl["kind"] == "claude" and old_cm != CFG.get("claude_model"))
        if changed:  # a different brain cannot continue the old conversation
            TH.forget()
            BUS.reset()
            BUS.emit("project", path=TH.project, git=is_git(TH.project) if TH.project else False)
            BRAIN.project = None
        BUS.emit("planner", **planner_info(), switched=changed)
        threading.Thread(target=BOOT.check_planner, daemon=True).start()
        return self._json({"ok": True, "planner": planner_info(), "new_thread": changed})

    def test_planner(self, body: dict):
        pl = self.draft(body)
        if pl["kind"] == "claude":
            BOOT.check_claude()
            it = BOOT.snapshot()["items"]
            st = next(i for i in it if i["id"] == "planner")
            return self._json({"ok": st["status"] == "ok", "reply": st["detail"]}, 200 if st["status"] == "ok" else 400)
        key = (body.get("api_key") or "").strip() or planner_key(pl)[0]
        base, model = planner_base(pl), pl.get("model") or ""
        if not base or not model:
            return self._json({"error": "fill in the base URL and the model"}, 400)
        t0 = time.time()
        try:
            reply = cp.simple_chat(base, key, model, "Reply with the single word OK.")
        except cp.ApiError as e:
            return self._json({"error": f"{e}\n{model} refuses even a one-line message with no tools: "
                               "the problem is the model or its provider, so pick another model."}, 400)
        try:   # the planner reads files and writes PLAN.md through tools: the model must accept them
            cp.tool_chat(base, key, model)
        except cp.ApiError as e:
            return self._json({"error": f"{model} answers plain messages but refuses tool definitions: {e}\n"
                               "The planner needs tool calling: pick a model that supports tools."}, 400)
        return self._json({"ok": True, "reply": reply[:200] or "(empty reply)", "ms": int((time.time() - t0) * 1000)})


BRAIN = BrainWatcher()
LOCAL = ll.LocalModel(STATE_DIR)
atexit.register(LOCAL.stop)
OCSERVE = live_coder.OcServe(STATE_DIR)
atexit.register(OCSERVE.stop)
OUTSIDE = outside.OutsideWatcher(
    lambda ev_type, /, **d: BUS.emit(ev_type, persist=False, **d),
    is_app_session=lambda sid: sid in APP_SESSIONS,
    app_offload_project=lambda: TH.offload_project,
    known_projects=lambda: list(CFG["projects"]),
    idle_minutes=float(CFG.get("outside_idle_min") or 20))
OUTSIDE.enabled = bool(CFG.get("watch_outside", True))


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False  # on Windows, reuse lets two servers share one port

    def server_bind(self):
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def already_running(port: int) -> bool:
    try:  # quick TCP probe first: on Windows a refused localhost connect can take ~2 s otherwise
        socket.create_connection(("127.0.0.1", port), timeout=0.3).close()
    except OSError:
        return False
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state", timeout=1.5) as r:
            return "max_offload_runs" in json.loads(r.read())
    except Exception:
        return False


def main() -> None:
    base = int(os.environ.get("TOKEN_ORCHESTRATOR_PORT") or CFG["port"])
    no_browser = bool(os.environ.get("TOKEN_ORCHESTRATOR_NO_BROWSER"))
    port_file = STATE_DIR / "port.txt"
    try:
        last = int(port_file.read_text().strip())
    except (OSError, ValueError):
        last = base
    for port in dict.fromkeys([last, base]):
        if already_running(port):
            print(f"Token Orchestrator is already running at http://127.0.0.1:{port}/")
            if not no_browser:
                webbrowser.open(f"http://127.0.0.1:{port}/")
            return
    srv = None
    for port in range(base, base + 20):
        try:
            srv = Server(("127.0.0.1", port), Handler)
            break
        except OSError:
            print(f"port {port} is busy, trying {port + 1}", flush=True)
    if srv is None:
        sys.exit(f"No free port between {base} and {base + 19}. Set \"port\" in config.json.")
    if TH.project and not any(e["type"] == "project" for e in BUS.events):
        BUS.emit("project", path=TH.project, git=is_git(TH.project))
    BRAIN.start()
    OUTSIDE.start()
    threading.Thread(target=UP.prune, daemon=True).start()
    BOOT.start()
    port_file.write_text(str(port))
    url = f"http://127.0.0.1:{port}/"
    print(f"Token Orchestrator on {url}  (Ctrl+C or close this window to stop)", flush=True)
    if not no_browser:
        threading.Timer(0.8, webbrowser.open, args=(url,)).start()
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        LOCAL.stop()
        OCSERVE.stop()


if __name__ == "__main__":
    main()
