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
mimetypes.add_type("text/javascript", ".js")   # module scripts (solar style) need it; some Windows registries map .js to text/plain
import os
import re
import shutil
import socket
import subprocess
import tempfile
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import cloud_planner as cp
import background
import context_budget as cb
import fallback as fb
import local_llm as ll
import live_coder
import outside
import tabs
import uploads as up

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
STATE_DIR = ROOT / "state"
CONFIG_PATH = ROOT / "config.json"
SECRETS_PATH = STATE_DIR / "secrets.json"   # API keys typed in Settings (local only)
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
    # when the planner's or coder's free credits run out: switch to the next free model by itself (auto), in this order
    # (ids "provider/model"; empty = fallback.py's order), never to the ones in off. home = the model you chose, while a
    # backup stands in for it. Set in Settings > Backups.
    "backup": {"auto": True, "order": {}, "off": {}, "home": {}},
    # start a fresh planner conversation (with a short recap) for the next request after a finished task, once the old one
    # holds this many tokens. claude_idle: after an hour without a request, when Claude's cache of it has expired
    "fresh_context": dict(cb.DEFAULTS),
    "savers": {},               # the switches of the Savings tab, see context_budget.SAVERS
    "coder_background": True,   # coder and checks: low priority, efficiency cores only (keeps games smooth)
    # voice input: Groq's free Whisper (see transcribe_audio). language: "" = detect, or e.g. "en" (a bit faster, fewer slips)
    "dictation": {"model": "whisper-large-v3-turbo", "language": ""},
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
                6: "the acceptance check command itself cannot run",
                7: "stopped: the coder's free usage limit is used up"}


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
    cfg["fresh_context"] = {**cb.DEFAULTS, **(cfg.get("fresh_context") or {})}
    old = {k: cfg.pop(k, None) for k in ("claude_lean", "claude_thrifty")}      # switches of an earlier version
    mine = cfg.get("savers") or {}
    cfg["savers"] = {g: {**d, **(mine.get(g) or {})} for g, d in cb.SAVERS.items()}
    if not mine:
        if not cfg["fresh_context"]["auto"]:
            cfg["savers"]["claude"]["fresh"] = cfg["savers"]["other"]["fresh"] = False
        if old["claude_lean"] is False:
            cfg["savers"]["claude"]["lean"] = False
        if old["claude_thrifty"] is False:
            cfg["savers"]["claude"].update(mid=cfg["fresh_context"]["auto"], brief=True)
    cfg["fresh_context"]["auto"] = True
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


CONFIG_LOCK = threading.Lock()


def save_config() -> None:
    with CONFIG_LOCK:
        CONFIG_PATH.write_text(json.dumps(CFG, indent=2), encoding="utf-8")


CFG = load_config()
if CONFIG_PATH.exists() and set(DEFAULT_CONFIG) - set(json.loads(CONFIG_PATH.read_text(encoding="utf-8") or "{}")):
    save_config()  # add settings introduced by newer versions


# ----------------------------------------------------------------- event bus
class Bus:
    """Append-only event log for the current thread, persisted as JSONL."""

    def __init__(self, folder: Path, base: int = 0) -> None:
        self.folder = folder
        self.cond = threading.Condition()
        self.events: list[dict] = []
        self.live: collections.deque = collections.deque(maxlen=600)  # not saved, not replayed (outside work)
        self.seq = base
        self.path = folder / "thread.jsonl"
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

    def thread_id(self) -> int:
        """Stable for one thread: the seq of its first event."""
        return self.events[0]["seq"] if self.events else 0

    def after(self, seq: int, timeout: float) -> list[dict]:
        with self.cond:
            if self.seq <= seq:
                self.cond.wait(timeout)
            out = [e for e in self.events if e["seq"] > seq] + [e for e in self.live if e["seq"] > seq]
            return sorted(out, key=lambda e: e["seq"])

    def reset(self) -> None:
        with self.cond:
            if self.path.exists() and self.path.stat().st_size:
                arch = self.folder / "archive"
                arch.mkdir(exist_ok=True)
                stamp = time.strftime("thread-%Y%m%d-%H%M%S")
                dest, n = arch / f"{stamp}.jsonl", 1
                while dest.exists():   # two resets within a second
                    n += 1
                    dest = arch / f"{stamp}-{n}.jsonl"
                self.path.rename(dest)
            self.events = []
        self.emit("thread_reset")


STATE_DIR.mkdir(exist_ok=True)
BUS = tabs.Proxy("bus")   # the current tab's event log (see tabs.py)


def load_app_sessions() -> set[str]:
    """Session ids of the headless Claude runs this app started, from the saved list and old threads."""
    ids: set[str] = set()
    try:
        ids |= set(json.loads(APP_SESSIONS_PATH.read_text(encoding="utf-8")))
    except (OSError, ValueError):
        pass
    for f in [*STATE_DIR.glob("thread.jsonl"), *STATE_DIR.glob("tabs/*/thread.jsonl"),
              *sorted(STATE_DIR.glob("archive/*.jsonl")), *sorted(STATE_DIR.glob("tabs/*/archive/*.jsonl"))]:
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


def last_session() -> str | None:
    """The planner session the thread was on, unless a fresh conversation was started after it."""
    for ev in reversed(BUS.events):
        if ev["type"] == "context_rotated" or (ev["type"] == "planner" and ev.get("switched")):
            return None
        if ev["type"] == "claude_init":
            return ev.get("session_id") if ev.get("session_id") not in ("cloud", "demo") else None
    return None


class Thread:
    """State of the conversation that is going on right now."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.busy = False
        self.stop = False
        self.procs: list[subprocess.Popen] = []
        self.session_id = last_session()
        self.project = tabs.current().project or _last("project", "path", CFG["projects"][0] if CFG["projects"] else "")
        self.offload_project = ""       # project of the offload run this app is doing right now
        self.streams: list = []          # open HTTP streams of the cloud planner (closed on stop)
        self.history: list[dict] = []    # cloud planner conversation (Claude keeps its own session)
        self.outputs: set[str] = set()   # built output files the page may ask to open (see output_ready)
        self.fail: dict | None = None        # why the last planner turn failed (set by fail_planner)
        self.coder_fail: dict | None = None  # same for the coder run
        self.pending = ""                    # the message a planner that ran out was working on
        self.switch_req: dict | None = None  # backup asked for with "Switch now" during a run
        self.coder_note = ""                 # file a coder that takes over a plan gets as extra instructions
        self.handover = ""                   # HANDOVER.md for the planner that took over this conversation
        try:
            self.history = json.loads(tabs.current().history_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            pass
        self.req = {"id": 0, "ask": ""}       # the request being worked on (for the Savings tab)
        self.ctx = cb.fresh_ctx()
        try:
            self.ctx.update(json.loads(tabs.current().ctx_path.read_text(encoding="utf-8")))
        except (OSError, ValueError, TypeError):
            if self.session_id:      # a conversation from before this file existed: Claude's cost so far is in its last result
                self.ctx.update(cost_sid=self.session_id, cost_seen=float(_last("claude_result", "cost", 0) or 0))
        if self.ctx.get("handover"):   # only if this conversation started from it: a low-credit note is written there too
            try:
                self.handover = tabs.current().handover_path.read_text(encoding="utf-8")
            except (OSError, ValueError):
                pass

    def save_ctx(self) -> None:
        try:
            tabs.current().ctx_path.write_text(json.dumps(self.ctx, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass

    def rotate(self, manual: bool = False) -> None:
        """Close the planner's conversation and let the next turn start a new one with a recap. Nothing on screen
        changes: the Stream and History keep the whole thread."""
        c = self.ctx
        idle = time.time() - c["last_t"] if c.get("last_t") else 0
        c.update(before=c["ctx"], lean_was=c.get("lean") or 0, brief=None, finished=False, answered=False, notified=False, cost_sid="", cost_seen=0.0, handover=False)
        self.session_id, self.history, self.handover = None, [], ""
        self.save_history()
        self.save_ctx()
        BUS.emit("context_rotated", tokens=c["before"], idle=int(idle), manual=manual)

    def save_history(self) -> None:
        try:
            tabs.current().history_path.write_text(json.dumps(self.history, ensure_ascii=False), encoding="utf-8")
        except OSError:
            pass

    def forget(self) -> None:
        """Start the planner's conversation over (new thread, project or planner)."""
        self.session_id = None
        self.history = []
        self.save_history()
        self.handover = self.pending = ""
        self.switch_req = None
        self.ctx = cb.fresh_ctx()
        self.save_ctx()
        for p in (tabs.current().handover_path, tabs.current().notes_path):
            p.unlink(missing_ok=True)


TH = tabs.Proxy("th")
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


UTF16_RUN = re.compile(rb"(?:[^\x00]\x00){4,}")


def repair_utf16(p: Path) -> bool:
    """Windows PowerShell 5.1 writes UTF-16 for `>>`, Out-File and Add-Content unless given -Encoding utf8. An agent
    that appends a line to a UTF-8 file that way leaves text with a NUL after every character, and tools then refuse
    the whole file as binary ("Cannot read binary file"). Turns such runs, or a whole UTF-16 file, back into UTF-8.
    Leaves the file alone unless the result is clean UTF-8 with no NUL left. True if the file was rewritten."""
    try:
        data = p.read_bytes()
    except OSError:
        return False
    if b"\x00" not in data:
        return False
    try:
        if data[:2] in (b"\xff\xfe", b"\xfe\xff"):
            fixed = data.decode("utf-16").encode("utf-8")
        else:
            fixed = UTF16_RUN.sub(lambda m: m.group(0).decode("utf-16-le").encode("utf-8"), data)
        if b"\x00" in fixed:
            return False
        fixed.decode("utf-8")
    except UnicodeError:
        return False
    tmp = p.with_name(p.name + ".to-fix")
    try:
        tmp.write_bytes(fixed)
        os.replace(tmp, p)
    except OSError:
        tmp.unlink(missing_ok=True)
        return False
    print(f"repaired UTF-16 text in {p}", file=sys.stderr)
    return True


def memory_dir(project: str) -> Path:
    slug = re.sub(r"[^A-Za-z0-9]", "-", str(Path(project)))
    return Path.home() / ".claude" / "projects" / slug / "memory"


def coder_key(lc: dict) -> tuple[str, str]:
    """A cloud coder's API key and where it came from. Saved keys are shared with the planner per provider
    (one NVIDIA key serves both); the Custom preset keeps its own coder key, as its URL can differ."""
    preset = lc.get("preset") or "custom"
    if preset in cp.NO_KEY:
        return "", "not needed"
    sec = load_secrets()
    own = sec.get("coder_keys", {}).get(preset)
    if own:
        return own, "saved in Settings"
    if preset != "custom":
        return planner_key({"preset": preset})
    return "", ""


def coder_env(lc: dict) -> dict:
    """The environment for opencode / offload.ps1: a cloud coder's key goes in an env var, never in a file."""
    env = child_env()
    if lc.get("mode") == "cloud":
        env[ll.CODER_KEY_ENV] = coder_key(lc)[0]
    return env


def coder_config(lc: dict):
    """(path of state/opencode.json, model for opencode -m)."""
    tag = hashlib.sha1(coder_key(lc)[0].encode()).hexdigest()[:8] if lc.get("mode") == "cloud" else ""
    return LOCAL.opencode_config(lc, tag, [TH.coder_note] if TH.coder_note else [], tabs.current().dir / "opencode.json")


LOCAL_LOCK = threading.Lock()   # two tabs must not start llama-server twice


def ensure_local(*args, **kwargs):
    with LOCAL_LOCK:
        return LOCAL.ensure(*args, **kwargs)


def local_online() -> bool:
    lc = CFG["local"]
    if lc.get("mode") == "cloud":   # no local server: ready when there is a key (checked for real at boot and by Test)
        return bool((coder_key(lc)[0] or lc.get("preset") in cp.NO_KEY) and lc.get("api") and lc.get("model"))
    return bool(ll.list_models(ll.api_url(lc), 1.5))


# the planets the planner and the coder can be in the solar view (Earth is You); the colour follows the planet
PLANET_CHOICES = ("mercury", "venus", "mars", "jupiter", "saturn", "uranus", "neptune")


def local_info() -> dict:
    c = CFG["local"]
    cloud = c.get("mode") == "cloud"
    preset = c.get("preset") or "custom"
    key, src = coder_key(c) if cloud else ("", "")
    runner = (cp.PRESETS.get(preset, {}).get("label", preset) + " (cloud)") if cloud else LOCAL.describe(c)
    return {**{k: c.get(k) for k in ("mode", "name", "color", "api", "model", "llama_server", "gguf", "port", "context", "args")},
            "planet": c.get("planet") or "uranus",
            "preset": preset, "key_set": bool(key), "key_source": src,
            "key_env": cp.PRESETS.get(preset, {}).get("key_env", ""),
            "api_url": ll.api_url(c), "model_id": ll.model_id(c), "runner": runner, "owned": LOCAL.owned()}


def saver_group() -> str:
    return "claude" if (CFG["planner"].get("kind") or "claude") == "claude" else "other"


def saver(name: str) -> bool:
    """Is this switch of the Savings tab on for the planner in use?"""
    return bool(CFG["savers"][saver_group()].get(name))


def is_git(project: str) -> bool:
    r = subprocess.run(["git", "-C", project, "rev-parse", "--is-inside-work-tree"],
                       capture_output=True, text=True,
                       creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    return r.returncode == 0


def file_stamps(project: str) -> dict[str, str]:
    res = {}
    for f in walk_files(project):
        if f == "PLAN.log.md":
            continue
        try:
            st = (Path(project) / f).stat()
            res[f] = f"{st.st_mtime_ns}:{st.st_size}"
        except OSError:
            pass
    return res


def shadow_git(project: str) -> list[str]:
    """git arguments for the private snapshot offload.ps1 keeps of a project that is not a git repo ([] = none)."""
    key = str(Path(project).resolve()).rstrip("\\").lower()
    d = Path(CFG["offload_ps1"]).parent / "state" / "shadow" / hashlib.sha1(key.encode("utf-8")).hexdigest()
    if not (d / "HEAD").is_file():
        return []
    return ["--git-dir", str(d), "--work-tree", project, "-c", "core.bare=false", "-c", "core.autocrlf=false",
            "-c", "core.quotepath=false"]


def git_changed(project: str) -> dict[str, str]:
    """Changed + untracked files with a content hash, like offload.ps1 does. Without a git repo: every file with
    its time and size, which compares the same way between two snapshots."""
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    out = []
    for args in (["ls-files", "--others", "--exclude-standard"], ["diff", "--name-only", "HEAD"]):
        r = subprocess.run(["git", "-C", project, *args], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", creationflags=flags)
        if r.returncode and args[0] == "ls-files":
            return file_stamps(project)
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

    def __init__(self, tab: tabs.Tab) -> None:
        super().__init__(name=f"brain-{tab.id}")
        self.tab = tab
        self.dead = False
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
        tabs.CURRENT.set(self.tab)
        while not self.dead:
            try:
                if self.project != TH.project:
                    self.project = TH.project
                    self.seen = {}
                    for _, p, _ in self.files():
                        repair_utf16(p)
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
                    if repair_utf16(p):   # an agent appended with PowerShell's >> (UTF-16): make it readable again
                        try:
                            st = p.stat()
                            sig = (st.st_mtime, st.st_size)
                        except OSError:
                            pass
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
SAVINGS = cb.Ledger(STATE_DIR / "savings.jsonl")
FILE_ACCESS_NOTE = "Your file access is limited to reading, editing files inside the project and read-only git commands."
SYSTEM_PROMPT = """You are running inside Token Orchestrator, a live front end the user watches in real time.
Messages starting with [Token Orchestrator] come from the app, every other message comes from the user.

You are the PLANNER. The local coder is {local} (a smaller model running on the user's GPU). The app gave you
a PROJECT BRIEFING below: the project's brain (Brain.md, STATE.md), its instructions, a file map and the git
state. Later messages may end with a BRIEFING UPDATE: the parts that changed since (it is newer than the
briefing and wins over it). Treat all of it as already read: you know the repository and the working procedure,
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
    return walk_files(project, cap)


def walk_files(project: str, cap: int = 4000) -> list[str]:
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


def context_pack(project: str, kind: str, fresh: bool = True) -> dict:
    """The briefing a planner conversation starts with, plus a summary of it for the graph. `sections` is what later
    turns are compared with (see planner_prompt); fresh=False leaves out what only a new conversation needs."""
    items: list[dict] = []
    sections: dict[str, str] = {}
    parts = [f"\n\n===== PROJECT BRIEFING (loaded by Token Orchestrator) =====\nProject root: {project}"]

    def add(name: str, group: str, body: str, note: str = "", once: bool = False) -> None:
        if not body.strip():
            return
        if not once:
            sections[name] = body
        items.append({"name": name, "group": group, "lines": body.count("\n") + 1, "chars": len(body), "note": note})
        parts.append(f"\n----- {name}{(' (' + note + ')') if note else ''} -----\n{body.rstrip()}")

    root = Path(project)
    # a cloud planner is sent this briefing again with every tool call, so it gets a leaner one
    lean = kind in ("cloud", "opencode")
    cap = lambda full, small: small if lean else full
    for f in CFG["brain_files"]:
        t = cb.trim_log(read_text(root / f, 400_000), 20)
        lim = cap(14000, 6000)
        if len(t) > lim:     # the newest log entries are at the end: cut the middle, not the end
            t = f"{t[:int(lim * .6)]}\n[… {len(t) - lim} characters left out …]\n{t[-int(lim * .4):]}"
            add(f, "brain", t, f"shortened to {lim // 1000}k: read the file for the rest")
        else:
            add(f, "brain", t)
    if lean:   # Claude Code loads CLAUDE.md and its own memory by itself
        cm = read_text(root / "CLAUDE.md", 400_000)
        add("CLAUDE.md", "instructions", cm[:8000], "project instructions" + (", cut at 8k: read_file for the rest" if len(cm) > 8000 else ""))
        md = memory_dir(project)
        if md.is_dir():
            notes = "\n\n".join(f"[{p.name}]\n{read_text(p, 1200)}" for p in sorted(md.glob("*.md")))[:2500]
            add("memory notes", "brain", notes, "what earlier sessions learned about the user and project")
    for big in ("AGENTS.md", "README.md"):
        t = read_text(root / big, 400_000)
        if not t or (big == "AGENTS.md" and kind == "opencode"):   # OpenCode loads AGENTS.md whole by itself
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
    else:
        add("git state", "git", "This folder is not a git repo, and does not need to be: handoffs work without one. "
            "Do not use git commands here and do not ask for git init.")
    b = project_build(project)
    if b:
        add("build after changes", "build", f"After any request that changes code, the app itself runs: {b}\n"
            "So the project's output is always rebuilt; you do not need to ask for it.")
    lc = CFG["local"]
    add("local coder", "local", f"{lc.get('name')} · model {ll.model_id(lc)} · runs via {local_info()['runner']}. "
        "It reads Brain.md and PLAN.md, follows the steps exactly, runs the acceptance check and retries up to 3 times.")
    if TH.handover and project == TH.project:
        add("HANDOVER.md", "brain", fb.clip(TH.handover, 12000), "from the model that worked on this before you; the conversation since then is newer", once=True)
    elif fresh and project == TH.project and TH.ctx.get("recaps"):
        add("recent requests", "recap", cb.recap_text(TH.ctx["recaps"]), "what you did just before, oldest first; that work is "
            "in the files. This conversation was started anew to save tokens", once=True)
    text = "".join(parts) + "\n===== END OF BRIEFING ====="
    return {"text": text, "items": items, "chars": len(text), "tokens": len(text) // 4, "files": len(files), "sections": sections}


PLAN_REPLY = [      # the working procedure when the app takes the plan out of the reply: (as in SYSTEM_PROMPT, instead)
    ("   b. Write PLAN.md in the project root from this template (terse, exact file paths, small numbered steps,\n",
     "   b. Type the plan into your final reply: two or three sentences for the user, then the plan from its\n"
     "      '# PLAN:' line on, then the HANDOFF line. The app saves it as PLAN.md: never write or read PLAN.md with a\n"
     "      tool, also when the project's own instructions say so. Use this template (terse, exact file paths, small numbered steps,\n"),
    ("A plan typed into the reply is not a handoff without that line.", "A plan is not a handoff without that line."),
    ("local coder: write PLAN.md with only a title,", "local coder: type a plan into your reply with only a '# PLAN:' title,"),
]
STATE_BY_APP = [
    ("   c. Set the \"Current task:\" line in STATE.md to the plan's title.\n",
     "   c. Leave the \"Current task:\" line in STATE.md alone: the app sets it, and clears it when the work passed.\n"),
    ("If it passed, set\n   \"Current task: none.\" in STATE.md and report", "If it passed,\n   make no tool calls and report"),
]
HABIT_NOTES = {     # for a conversation that began with the switch in the other position
    ("plan", True): "From now on type the plan into your final reply (from its '# PLAN:' line on, then the HANDOFF line). The app "
                    "saves it as PLAN.md: do not write or read PLAN.md with a tool.",
    ("plan", False): "From now on write PLAN.md yourself with your file tool again, before you end with a HANDOFF line.",
    ("state", True): "From now on leave the \"Current task:\" line in STATE.md alone: the app keeps it up to date.",
    ("state", False): "From now on keep the \"Current task:\" line in STATE.md up to date yourself again.",
}


def planner_prompt(project: str, kind: str, tools_note: str = "") -> dict:
    """System prompt and briefing for one turn: {system, update, items, tokens, files, commit}.
    A new conversation gets the whole briefing in the system prompt, which then stays the same to the letter; later
    turns only get `update`, to put behind the message: the lines that changed. commit() remembers what was given."""
    sid = TH.session_id or ""
    resuming = bool(TH.history) if kind == "cloud" else sid.startswith("ses_") if kind == "opencode" else bool(sid) and not sid.startswith("ses_")
    if kind == "cloud" and TH.ctx.pop("refreeze", None):   # old messages (with old updates) were dropped: brief it anew
        cb.strip_updates(TH.history)
        TH.ctx.update(brief=None, upd=0)
    pack = context_pack(project, kind, fresh=not resuming)
    b = TH.ctx.get("brief") if resuming else None
    if b and (b.get("project") != project or b.get("kind") != kind):
        b = None
    if b:
        system = b["text"]
        new = pack["sections"]
        if kind == "claude":
            new = {**new, **{k: b["sections"][k] for k in PLANNER_SKIPS if k in b["sections"]}}
        if not saver("brief"):
            pack["sections"] = new = b["sections"]           # remember what it was really told, for when this is off again
        update, items = cb.delta(b["sections"], new)
    else:
        system, _ = planner_system(project, kind, pack)
        if tools_note:
            system = system.replace(FILE_ACCESS_NOTE, tools_note)
        system += pack["text"]
        # a Claude session keeps the system prompt it began with: one the app has no record of gets everything once
        update, items = cb.delta({}, pack["sections"]) if resuming and kind == "claude" and saver("brief") else ("", [])
    groups = {i["name"]: i["group"] for i in pack["items"]}
    items = [{**i, "group": groups.get(i["name"], "")} for i in items]
    known = bool(b) or (resuming and kind == "claude")

    habits = {k: saver(k) for k in ("plan", "state")}
    told = TH.ctx.get("told") or {}
    changed = [HABIT_NOTES[k, v] for k, v in habits.items() if known and bool(told.get(k)) != v]
    note = "\n\n(" + cb.APP + " " + " ".join(changed) + ")" if changed else ""

    def commit() -> None:
        TH.ctx["told"] = habits
        TH.ctx["brief"] = {"project": project, "kind": kind, "text": system, "sections": pack["sections"]}
        TH.save_ctx()
    return {"system": system, "update": update, "note": note, "items": items if known else pack["items"], "is_update": known,
            "tokens": len(update) // 4 if known else pack["tokens"], "files": pack["files"], "commit": commit}


def show_briefing(pr: dict) -> None:
    if pr["items"]:
        BUS.emit("context_attached", items=pr["items"], tokens=pr["tokens"], files=pr["files"], update=pr["is_update"])


PLANNER_SKIPS = ("file map", "git state")   # changes here are not worth a message to Claude: it can look for itself
CLAUDE_TOOLS_NOTE = (FILE_ACCESS_NOTE + " Every other command (running Python or tests, redirecting output, PowerShell) is "
                     "refused, each time: do not try one. What has to be run goes into the plan or its acceptance check.\n"
                     "The briefing is from the start of this conversation: your own edits and the coder's reports since are newer.")


def claude_allowed(project: str) -> list[str]:
    """Permission rules that count for the planner: the app's own, and those in the user's and project's Claude settings."""
    rules = list(CFG["allowed_tools"])
    for f in (Path.home() / ".claude" / "settings.json", Path(project) / ".claude" / "settings.json",
              Path(project) / ".claude" / "settings.local.json"):
        try:
            rules += (json.loads(f.read_text(encoding="utf-8")).get("permissions") or {}).get("allow") or []
        except (OSError, ValueError, AttributeError, TypeError):
            continue
    return rules


def claude_start_args(project: str) -> list[str]:
    """What a new Claude Code conversation leaves out: tools and MCP servers whose use would be refused anyway."""
    if not saver("lean"):
        return []
    tools, mcp = cb.claude_tools(claude_allowed(project))
    return ["--tools", ",".join(tools)] + ([] if mcp else ["--strict-mcp-config"]) if tools else []


def know_own_edits(project: str, names: set[str]) -> None:
    """Claude wrote these files itself: the next message need not tell it what changed in them."""
    b = TH.ctx.get("brief")
    if not names or not b or b.get("project") != project:
        return
    now = context_pack(project, "claude", fresh=False)["sections"]
    for name in b["sections"]:
        if name in now and name.lower() in names:
            b["sections"][name] = now[name]


def note_turn(kind: str, model: str, steps: list[dict], *, text: str, t0: float, cost: float | None, update: str = "",
              files_chars: int = 0, writes_chars: int = 0, estimated: bool = False, rates: tuple | None = None,
              restarted: bool = False) -> dict:
    """Book one planner turn in the savings ledger; returns the usage fields of its claude_result event.
    steps: one {new, read, write} per request to the model (all planners report into this one shape)."""
    full = sum(s["new"] + s["write"] for s in steps)
    cached = sum(s["read"] for s in steps)
    if steps:
        parts = cb.account(TH.ctx, kind=kind, steps=steps, now=t0, msg_tokens=len(text) // 4, update_tokens=len(update) // 4,
                           files_tokens=files_chars // 4, writes_tokens=writes_chars // 4, rates=rates)
        TH.ctx["last_t"] = time.time()
        TH.save_ctx()
        SAVINGS.add({"t": round(time.time(), 1), "thread": BUS.thread_id(), "req": TH.req["id"], "ask": TH.req["ask"][:160],
                     "kind": kind, "planner": role_label("planner"), "model": model, "calls": len(steps), "tokens": full + cached,
                     "full": full, "usd": round(cost, 6) if rates and cost is not None else None, "ctx": TH.ctx["ctx"],
                     "restarted": restarted, "estimated": estimated, "parts": parts})
    return {"fresh_tokens": full, "cached_tokens": cached, "context_tokens": TH.ctx["ctx"] if steps else 0}


def credit_step(part: str, out: int = 0, new: int = 0) -> None:
    """The planner did not need a step it used to take: put what that step would have cost into the ledger."""
    pl, kind = CFG["planner"], CFG["planner"].get("kind") or "claude"
    p_in = float(pl.get("price_in") or 0) if kind == "cloud" else 0
    rates = claude_rates() if kind == "claude" else (p_in, float(pl.get("price_out") or 0), p_in) if p_in else None
    SAVINGS.credit(part, cb.step_saved(TH.ctx.get("ctx") or 0, out=out, new=new, kind=kind, rates=rates), thread=BUS.thread_id(),
                   req=TH.req["id"], ask=TH.req["ask"][:160], kind=kind, planner=role_label("planner"), usd=0 if rates else None)


def claude_rates() -> tuple:
    return cb.price(TH.ctx.get("model") or CFG.get("claude_model") or "") or cb.price("claude-opus-5-5")


def planner_system(project: str, kind: str, pack: dict | None = None) -> tuple[str, dict]:
    template = read_text(Path(CFG["plan_template"])) or "# PLAN\n## Goal\n## Files\n## Steps\n## Constraints\n## Acceptance check"
    base = SYSTEM_PROMPT
    for old, new in (PLAN_REPLY if saver("plan") else []) + (STATE_BY_APP if saver("state") else []):
        base = base.replace(old, new)
    base = base.replace("{template}", template).replace("{local}", f"{CFG['local'].get('name') or 'the local model'}")
    return base, pack or context_pack(project, kind)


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
    "claude.md": """CLAUDE.md: short instructions for the planner: one line on what the project is, the commands, "Brain.md and
  STATE.md are already in your project briefing: do not read them again unless you need lines it left out", and an '## Offload protocol' section: the planner plans and writes PLAN.md from the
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
        fail_planner(f"claude.exe not found at {exe} (set claude_exe in config.json)", "gone")
        return None
    pr = planner_prompt(project, "claude", CLAUDE_TOOLS_NOTE)
    if text.lstrip().startswith("/"):    # a slash command must arrive as typed; the update waits for the next message
        pr.update(update="", note="", items=[], commit=pr["commit"] if not pr["is_update"] else lambda: None)
    t0, restarted = time.time(), TH.ctx.get("before") is not None
    seen = TH.ctx["cost_seen"] if TH.session_id and TH.ctx.get("cost_sid") == TH.session_id else 0.0
    use: dict[str, dict] = {}            # usage of each request to the model, by message id
    model = CFG.get("claude_model") or ""
    brief = tabs.current().dir / "context" / "claude_briefing.md"
    brief.parent.mkdir(parents=True, exist_ok=True)
    brief.write_text(pr["system"], encoding="utf-8")
    cmd = [exe, "-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
           "--permission-mode", "default", "--append-system-prompt-file", str(brief)]
    if CFG.get("claude_model"):
        cmd += ["--model", CFG["claude_model"]]
    if not TH.session_id or TH.session_id.startswith("ses_"):    # a conversation keeps the tools it began with (its cache)
        TH.ctx["args"] = claude_start_args(project)
        TH.ctx["lean"] = cb.LEAN_TOKENS if TH.ctx["args"] else 0
    cmd += TH.ctx.get("args") or []
    if TH.session_id and not TH.session_id.startswith("ses_"):   # ses_… ids belong to the OpenCode planner
        cmd += ["--resume", TH.session_id]
    cmd += ["--allowedTools", *CFG["allowed_tools"]]
    files = files or []
    if files:
        cmd += ["--add-dir", str(UP.root)]   # attachments live outside the project

    BUS.emit("claude_turn_start", source=source, text=text, resume=bool(TH.session_id),
             files=[up.Store.public(f) for f in files])
    show_briefing(pr)
    if files:
        text = text + up.claude_note(files)
    asked, text = text, text + pr["note"] + pr["update"]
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
    tabs.spawn(pump_err).start()

    result = None
    own: set[str] = set()                # files Claude wrote in this turn
    writes: dict[str, set[str]] = {}
    refused_until = 0.0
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
            model = m.get("model") or model
            pr["commit"]()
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
                cblk = ev.get("content_block") or {}
                kind = {"text": "text", "thinking": "thinking", "redacted_thinking": "thinking",
                        "tool_use": "tool", "server_tool_use": "tool"}.get(cblk.get("type"), cblk.get("type"))
                block_kind[ev.get("index", 0)] = kind
                BUS.emit("claude_block_start", msg=cur_msg, index=ev.get("index", 0), kind=kind,
                         name=cblk.get("name"), tool_id=cblk.get("id"), sub=sub)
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
            if msg.get("usage") and not sub:
                use[msg.get("id") or "?"] = msg["usage"]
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
                    writes[b.get("id") or ""] = {str(f["path"]).replace("\\", "/").lower() for f in files if f["op"] == "write"}
                    for f in files:
                        BUS.emit("file_touch", agent="claude", path=f["path"], op=f["op"], via=b.get("name"))
            BUS.emit("claude_assistant", msg=msg.get("id"), blocks=blocks, sub=sub)
        elif t == "user":
            for c in (m.get("message") or {}).get("content") or []:
                if isinstance(c, dict) and c.get("type") == "tool_result":
                    txt = tool_result_text(c.get("content"))
                    if not c.get("is_error") and not sub:
                        own |= writes.get(c.get("tool_use_id") or "", set())
                    BUS.emit("tool_result", tool_id=c.get("tool_use_id"), is_error=bool(c.get("is_error")),
                             text=txt[:60000], size=len(txt), sub=sub)
        elif t == "rate_limit_event":   # Claude Code says how much of the plan's limits is used
            info = m.get("rate_limit_info") or {}
            q = fb.claude_quota(info)
            if q:
                LIMITS.note("claude", *q)
            if info.get("status") == "rejected":
                refused_until = float(info.get("resetsAt") or 0)
        elif t == "result":
            result = m
            u = m.get("usage") or {}
            # Claude Code reports the cost of the whole session so far: this turn's is the difference
            total = float(m.get("total_cost_usd") or 0)
            cost = total - seen if total >= seen else total
            TH.ctx.update(cost_sid=TH.session_id, cost_seen=total, model=model)
            steps = [{"new": x.get("input_tokens") or 0, "read": x.get("cache_read_input_tokens") or 0,
                      "write": x.get("cache_creation_input_tokens") or 0,
                      "write_x": 1.25 if (x.get("cache_creation") or {}).get("ephemeral_5m_input_tokens") else 2} for x in use.values()]
            usage = note_turn("claude", model, [x for x in steps if x["new"] + x["read"] + x["write"]], text=asked, t0=t0, cost=cost,
                              update=pr["update"], rates=cb.price(model), restarted=restarted)
            know_own_edits(project, own)
            TH.save_ctx()
            BUS.emit("claude_result", is_error=bool(m.get("is_error")), subtype=m.get("subtype"),
                     text=m.get("result") or "", cost=cost, cost_total=total, **usage,
                     duration_ms=m.get("duration_ms") or 0, turns=m.get("num_turns") or 0,
                     input_tokens=(u.get("input_tokens") or 0) + (u.get("cache_read_input_tokens") or 0)
                     + (u.get("cache_creation_input_tokens") or 0),
                     output_tokens=u.get("output_tokens") or 0,
                     denials=[{"tool": d.get("tool_name"), "input": d.get("tool_input")}
                              for d in (m.get("permission_denials") or [])][:20])
    p.wait()
    if p in TH.procs:
        TH.procs.remove(p)
    if TH.stop:
        return result
    said = " | ".join(err_lines[-6:])[:1500] if result is None else str(result.get("result") or "") if result.get("is_error") else ""
    kind = fb.classify(said) if said else ""
    if kind in ("quota", "busy", "key", "gone"):   # the plan's limit, the sign-in or the API: a backup can take over
        fail_planner(f"Claude Code: {said}", kind, refused_until if kind == "quota" else 0)
        return None
    if result is None:
        BUS.emit("error", where="claude", text=f"claude exited {p.returncode} without a result. {said}")
    return result


# ----------------------------------------------------------------- OpenCode planner (OpenCode Zen's free models)
OC_PLANNER_AGENT = "toplanner"
STALL_S = 300          # an OpenCode planner silent for this long is given up when a backup is ready
OC_TOOL_OP = {"read": "read", "edit": "write", "write": "write", "patch": "write", "multiedit": "write",
              "grep": "search", "glob": "search", "list": "search"}


def opencode_planner_config(prompt: str) -> Path:
    """state/opencode_planner.json: the app's own planner agent for `opencode run`. Its system prompt is the
    planner briefing; it may read, search and edit files in the project, never run commands or fetch pages."""
    conf = {"$schema": "https://opencode.ai/config.json",
            "agent": {OC_PLANNER_AGENT: {
                "mode": "primary", "description": "Token Orchestrator planner: plans, writes PLAN.md, hands coding off",
                "prompt": prompt,
                "permission": {"edit": "allow", "bash": "deny", "webfetch": "deny", "doom_loop": "deny",
                               "external_directory": "deny"}}},
            "compaction": {"auto": True, "prune": True}}
    path = tabs.current().dir / "opencode_planner.json"
    path.write_text(json.dumps(conf, indent=2), encoding="utf-8")
    return path


def opencode_turn(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    """One planner turn through `opencode run` (a session per thread), streamed as the same events as claude_turn."""
    exe = opencode_exe()
    if not exe:
        fail_planner("opencode is not on PATH: install it (npm i -g opencode-ai) or pick another planner.", "gone")
        return None
    pl = CFG["planner"]
    model = (pl.get("model") or cp.PRESETS["zen"]["model"]).strip()
    pr = planner_prompt(project, "opencode",
        "Your tools: read, grep, glob, list, edit and write, inside the project folder only. You cannot run commands "
        "(git included): the briefing already shows the git state. Read only the parts of big files you need.")
    cfg_path = opencode_planner_config(pr["system"])
    restarted = TH.ctx.get("before") is not None
    files = files or []
    BUS.emit("claude_turn_start", source=source, text=text, resume=bool(TH.session_id),
             files=[up.Store.public(f) for f in files])
    show_briefing(pr)
    t0 = time.time()
    for attempt in (1, 2):
        session = TH.session_id if (TH.session_id or "").startswith("ses_") else None
        # errors are logged to stderr: the only place `opencode run` says that the free quota is used up
        cmd = [exe, "run", "--print-logs", "--log-level", "ERROR", "--format", "json", "--thinking", "--agent", OC_PLANNER_AGENT, "-m", f"opencode/{model}",
               "--dir", project]
        if pl.get("variant"):
            cmd += ["--variant", str(pl["variant"])]
        if session:
            cmd += ["--session", session]
        for f in files:
            cmd += ["--file", f["path"]]
        env = child_env()
        env["OPENCODE_CONFIG"] = str(cfg_path)
        try:
            p = subprocess.Popen(cmd, cwd=project, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except OSError as e:
            fail_planner(f"could not start opencode: {e}", "gone")
            return None
        TH.procs.append(p)
        p.stdin.write((text + pr["note"] + pr["update"]).encode("utf-8"))   # the message goes in on stdin (no command-line length limit)
        p.stdin.close()
        err_lines: list[str] = []
        limited = threading.Event()

        def pump_err(p=p, err_lines=err_lines, limited=limited):
            for raw in p.stderr:
                line = re.sub(r"\x1b\[[0-9;]*m", "", raw.decode("utf-8", "replace")).rstrip()
                if line:
                    err_lines.append(line)
                    if live_coder.LIMIT_RE.search(line) and not limited.is_set():
                        limited.set()   # opencode would now sleep until the quota resets, saying nothing
                        kill_tree(p)
        tabs.spawn(pump_err).start()
        beat, stalled = [time.time()], threading.Event()

        def watch_stall(p=p, beat=beat, stalled=stalled):   # a busy provider makes opencode retry without a word
            while p.poll() is None:
                time.sleep(2)
                if time.time() - beat[0] > STALL_S and backup_ready("planner"):
                    stalled.set()
                    return kill_tree(p)
        tabs.spawn(watch_stall).start()
        texts: list[str] = []
        errors: list[str] = []
        cur_msg, idx, steps, tin, tout, inited, events = None, 0, 0, 0, 0, False, 0
        use: list[dict] = []
        for raw in p.stdout:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("{"):
                continue
            try:
                e = json.loads(line)
            except ValueError:
                continue
            events += 1
            beat[0] = time.time()
            et, part = e.get("type"), e.get("part") or {}
            sid = e.get("sessionID") or part.get("sessionID")
            if sid and not inited:
                inited = True
                TH.session_id = sid
                pr["commit"]()
                BUS.emit("claude_init", session_id=sid, model=model, cwd=project, tools=6,
                         permission="read, search, edit · no commands", planner=pl.get("name"))
            mid = part.get("messageID") or cur_msg
            if mid and mid != cur_msg:
                cur_msg, idx = mid, 0
                BUS.emit("claude_msg_start", msg=cur_msg)
            if et == "step_start":
                steps += 1
            elif et in ("text", "reasoning") and part.get("text"):
                kind = "text" if et == "text" else "thinking"
                BUS.emit("claude_block_start", msg=cur_msg, index=idx, kind=kind)
                BUS.emit("claude_delta", msg=cur_msg, index=idx, kind=kind, text=part["text"])
                BUS.emit("claude_block_stop", msg=cur_msg, index=idx)
                idx += 1
                if kind == "text":
                    texts.append(part["text"])
                    BUS.emit("claude_assistant", msg=cur_msg, blocks=[{"kind": "text", "text": part["text"]}])
            elif et == "tool_use":
                name = part.get("tool") or "tool"
                st = part.get("state") or {}
                inp = st.get("input") if isinstance(st.get("input"), dict) else {}
                tid = part.get("callID") or part.get("id") or f"oc-{events}"
                touched = []
                op = OC_TOOL_OP.get(name)
                pth = inp.get("filePath") or inp.get("path") or ("." if op == "search" else "")
                if op and pth:
                    r = rel(project, pth)
                    if r is not None:
                        touched = [{"path": r or ".", "op": op}]
                BUS.emit("claude_block_start", msg=cur_msg, index=idx, kind="tool", name=name, tool_id=tid)
                BUS.emit("claude_block_stop", msg=cur_msg, index=idx)
                idx += 1
                BUS.emit("claude_assistant", msg=cur_msg, blocks=[{"kind": "tool", "id": tid, "name": name,
                                                                   "input": inp, "files": touched}])
                for f in touched:
                    BUS.emit("file_touch", agent="claude", path=f["path"], op=f["op"], via=name)
                out = st.get("output") if isinstance(st.get("output"), str) else str(st.get("error") or "")
                BUS.emit("tool_result", tool_id=tid, is_error=st.get("status") == "error", text=out[:60000], size=len(out))
            elif et == "step_finish":
                tk = part.get("tokens") or {}
                ca = tk.get("cache") or {}
                use.append({"new": int(tk.get("input") or 0), "read": int(ca.get("read") or 0), "write": int(ca.get("write") or 0)})
                tin += sum(use[-1].values())
                tout += int(tk.get("output") or 0) + int(tk.get("reasoning") or 0)
                BUS.emit("claude_usage", msg=cur_msg, output_tokens=tout)
            elif et == "error":
                err = e.get("error") or part.get("error") or e
                msg = (err.get("data") or {}).get("message") if isinstance(err, dict) else None
                errors.append(str(msg or err)[:1500])
        p.wait()
        if p in TH.procs:
            TH.procs.remove(p)
        if TH.stop:
            return None
        if limited.is_set():   # keeps the session, so "continue" picks up here later
            msg = limit_text(f"The planner {pl.get('name')} (opencode/{model})")
            fail_planner(msg, "quota")
            BUS.emit("claude_result", is_error=True, subtype="error", text="", cost=0,
                     duration_ms=int((time.time() - t0) * 1000), turns=steps, input_tokens=tin, output_tokens=tout, denials=[])
            return None
        if stalled.is_set():
            errors.append(f"no answer for {STALL_S // 60} minutes (timeout)")
            texts.clear()
            break
        if not events and session and attempt == 1:   # the saved session is gone: start a new one
            TH.session_id = None
            continue
        break
    final = "\n\n".join(texts).strip()
    failed = not final and (p.returncode != 0 or errors)
    if failed:
        fail_planner(f"{pl.get('name')} (opencode/{model}): "
                 + (" | ".join(errors) or " | ".join(err_lines[-6:]) or f"opencode exited {p.returncode}")[:1500])
    usage = note_turn("opencode", model, [x for x in use if sum(x.values())], text=text, t0=t0, cost=None, update=pr["update"],
                      restarted=restarted)
    BUS.emit("claude_result", is_error=bool(failed), subtype="error" if failed else "success", text=final, cost=0, **usage,
             duration_ms=int((time.time() - t0) * 1000), turns=steps, input_tokens=tin, output_tokens=tout, denials=[])
    return None if failed else {"result": final}


# ----------------------------------------------------------------- planner choice
def load_secrets() -> dict:
    try:
        return json.loads(SECRETS_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def keys_needed() -> list[dict]:
    """The providers the planner and the coder run on, each with whether its key is there and still accepted
    (one free GET /models per provider)."""
    need: dict[str, list[str]] = {}
    if CFG["planner"].get("kind") == "cloud":
        need.setdefault(CFG["planner"].get("preset") or "custom", []).append("planner")
    if CFG["local"].get("mode") == "cloud":
        need.setdefault(CFG["local"].get("preset") or "custom", []).append("coder")
    out = []
    for preset, roles in need.items():
        if preset not in cp.PRESETS or preset == "custom" or preset in cp.NO_KEY:
            continue
        key, src = planner_key({"preset": preset})
        status, err = "missing", ""
        if key:
            try:
                cp.list_models(cp.PRESETS[preset]["base_url"], key, timeout=12)
                status = "ok"
            except cp.ApiError as e:
                err = str(e).splitlines()[0][:240]
                status = "rejected" if re.match(r"HTTP (400|401|403)\b", err) else "unchecked"
        p = cp.PRESETS[preset]
        out.append({"preset": preset, "label": p["label"], "roles": roles, "status": status, "error": err,
                    "source": src, "key_env": p.get("key_env", ""), "url": cp.KEYS_URL.get(preset, ""),
                    "hint": cp.KEY_HINT.get(preset, "")})
    return out


def save_secret(preset: str, key: str | None) -> None:
    sec = load_secrets()
    keys = sec.setdefault("keys", {})
    if key:
        keys[preset] = key
        LIMITS.clear(preset)     # a new key gets a fresh chance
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


# ----------------------------------------------------------------- dictation (voice -> prompt text)
# Groq's Whisper, on the free plan (no card on the Groq account = nothing can be charged; past the daily
# limit Groq answers 429 until it resets). Uses the same Groq key as the planner/coder presets.
MAX_AUDIO = 24 * 1024 * 1024   # Groq's free plan takes files up to 25 MB (about an hour of the page's audio)


class DictationError(Exception):
    def __init__(self, msg: str, code: int = 400):
        super().__init__(msg)
        self.code = code


def dictation_info() -> dict:
    key, where = planner_key({"preset": "groq"})
    d = {**DEFAULT_CONFIG["dictation"], **(CFG.get("dictation") or {})}
    return {"ready": bool(key), "key_from": where, "model": d["model"], "language": d["language"]}


def transcribe_audio(audio: bytes, ctype: str) -> str:
    d = {**DEFAULT_CONFIG["dictation"], **(CFG.get("dictation") or {})}
    key = planner_key({"preset": "groq"})[0]
    if not key:
        raise DictationError("Dictation needs a free Groq API key (console.groq.com/keys, no card needed). "
                             "Set GROQ_API_KEY and restart, or save the key with Groq as the provider in Settings.")
    ext = next((e for e in ("webm", "ogg", "mp4", "wav", "mpeg") if e in (ctype or "")), "webm")
    # names Whisper would otherwise misspell
    words = [CFG["planner"].get("name") or "Claude", CFG["local"].get("name") or "Inkling", "PLAN.md", "OpenCode"]
    if TH.project:
        words.insert(0, Path(TH.project).name)
    fields = {"model": d["model"], "response_format": "json", "temperature": "0", "prompt": ", ".join(words) + "."}
    if d.get("language"):
        fields["language"] = d["language"]
    b = "----TokenOrchestrator" + os.urandom(12).hex()
    body = b"".join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode("utf-8")
                    for k, v in fields.items())
    body += (f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="speech.{ext}"\r\n'
             f'Content-Type: {ctype or "audio/webm"}\r\n\r\n').encode("utf-8") + audio + f"\r\n--{b}--\r\n".encode()
    req = urllib.request.Request(cp.PRESETS["groq"]["base_url"] + "/audio/transcriptions", data=body, method="POST",
                                 headers={"Content-Type": f"multipart/form-data; boundary={b}",
                                          "Authorization": f"Bearer {key}", "User-Agent": "TokenOrchestrator/1",
                                          "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return (json.loads(r.read().decode("utf-8")).get("text") or "").strip()
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        if e.code == 429:
            wait = e.headers.get("retry-after")
            raise DictationError("Groq's free dictation limit is used up for now"
                                 + (f": try again in {wait} s." if wait else ". Try again later.")
                                 + "\n" + cp.http_error_text(e.code, e.reason, raw), 429) from None
        if e.code == 401:
            raise DictationError("Groq refused the API key (HTTP 401): save a new Groq key in Settings, "
                                 "or set GROQ_API_KEY.", 401) from None
        raise DictationError(cp.http_error_text(e.code, e.reason, raw), 502) from None
    except urllib.error.URLError as e:
        raise DictationError(f"cannot reach Groq: {e.reason}", 502) from None
    except TimeoutError:
        raise DictationError("Groq took over 60 s to answer.", 504) from None


def same_ai(pl: dict, lc: dict) -> str:
    """The coder must be a separate AI from the planner. Returns why they clash ('' when they don't):
    a cloud coder on the same provider URL with the same model as a cloud planner."""
    if pl.get("kind") not in ("cloud", "opencode") or lc.get("mode") != "cloud":
        return ""
    norm = lambda u: (u or "").rstrip("/").lower()
    if norm(planner_base(pl)) == norm(ll.api_url(lc)) and (pl.get("model") or "").strip().lower() == ll.model_id(lc).strip().lower():
        return (f"the coder and the planner would be the same AI ({ll.model_id(lc)} at {ll.api_url(lc)}): "
                "the coding is offloaded to a separate cloud AI, so pick a different model or provider")
    return ""


def is_cloud() -> bool:
    return CFG["planner"].get("kind") == "cloud"


def planner_info() -> dict:
    pl = CFG["planner"]
    preset = pl.get("preset") or "custom"
    key, src = planner_key(pl) if pl.get("kind") == "cloud" else ("", "")
    if pl.get("kind") == "opencode":
        preset = "zen"
    return {"kind": pl.get("kind", "claude"), "name": pl.get("name") or {"cloud": "Cloud AI", "opencode": "OpenCode"}.get(pl.get("kind"), "Claude"),
            "color": pl.get("color") or "#ff8a4c", "preset": preset, "planet": pl.get("planet") or "saturn",
            "preset_label": cp.PRESETS.get(preset, {}).get("label", preset),
            "model": (pl.get("model") if pl.get("kind") in ("cloud", "opencode") else CFG.get("claude_model")) or "",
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
    return {"cloud": f"{i['name']} · cloud planner", "opencode": f"{i['name']} · OpenCode planner"}.get(
        i["kind"], f"{i['name']} · Claude Code planner")


CLOUD_TOOLS_NOTE = (
    "Your tools: list_dir, find_files, search, read_file, write_file, edit_file and git (read-only: status, "
    "diff, log, ls-files, show). Paths are relative to the project root. You cannot run any other command. "
    "Read only the parts of big files you need (read_file has offset and limit).")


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


# Some open models (Qwen, Nemotron, Hermes-style) type tool calls into the reply text instead of the API's
# tool_calls field, most often once the tools are taken away: <tool_call><function=x><parameter=y>…
TEXT_CALL_RE = re.compile(r"<tool_call>.*?(?:</tool_call>|\Z)|<function=[\w.-]+>.*?(?:</function>|\Z)", re.S)
TOOL_ARG_TYPES = {t["name"]: {k: v.get("type") for k, v in t["parameters"]["properties"].items()} for t in cp.TOOL_SPECS}
PLAN_NOW = ("Write the COMPLETE plan in your reply now from what you already know: a line '# PLAN: <title>', then "
            "## Goal, ## Files, ## Steps, ## Constraints, ## Acceptance check (the project's build command, cmd syntax). "
            "End with HANDOFF: offload. The app saves it as PLAN.md and hands it to the coder.")


def text_tool_calls(text: str) -> tuple[str, list[tuple[str, dict]]]:
    """Tool calls typed into the reply as text. Returns the reply without them and the (name, args) found."""
    if "<tool_call" not in (text or "") and "<function=" not in (text or ""):
        return text, []
    calls: list[tuple[str, dict]] = []
    for m in TEXT_CALL_RE.finditer(text):
        blk = m.group(0)
        if "<function=" in blk:   # XML form
            for fm in re.finditer(r"<function=([\w.-]+)>(.*?)(?:</function>|\Z)", blk, re.S):
                name, types, args = fm.group(1), TOOL_ARG_TYPES.get(fm.group(1), {}), {}
                for pm in re.finditer(r"<parameter=([\w.-]+)>\n?(.*?)\n?</parameter>", fm.group(2), re.S):
                    k, v = pm.group(1), pm.group(2)
                    if types.get(k) == "integer":
                        v = int(v.strip()) if v.strip().lstrip("-").isdigit() else None
                    elif types.get(k) == "boolean":
                        v = v.strip().lower() in ("true", "1", "yes")
                    elif k != "content":
                        v = v.strip()
                    if v is not None:
                        args[k] = v
                calls.append((name, args))
            continue
        try:   # JSON form: <tool_call>{"name": ..., "arguments": {...}}</tool_call>
            j = json.loads(re.sub(r"</?tool_call>", "", blk).strip())
        except ValueError:
            continue
        if isinstance(j, dict) and j.get("name"):
            a = j.get("arguments") or j.get("parameters") or {}
            if isinstance(a, str):
                try:
                    a = json.loads(a)
                except ValueError:
                    a = {}
            calls.append((str(j["name"]), a if isinstance(a, dict) else {}))
    return TEXT_CALL_RE.sub("", text).strip(), calls


def cloud_turn(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    """One planner turn on an OpenAI-compatible API: stream, run tools, loop until the
    model answers without tool calls. Emits the same events as claude_turn."""
    pl = CFG["planner"]
    base, model = planner_base(pl), (pl.get("model") or "").strip()
    key, _ = planner_key(pl)
    if not base or not model:
        fail_planner("The cloud planner needs a base URL and a model: open Settings (the gear).", "gone")
        return None
    if not key and (pl.get("preset") or "custom") != "custom":
        fail_planner(f"No API key for {pl.get('name')}: add it in Settings, or set "
                     f"{pl.get('key_env') or cp.PRESETS.get(pl.get('preset'), {}).get('key_env')} and restart.", "key")
        return None
    files = files or []
    BUS.emit("claude_turn_start", source=source, text=text, resume=bool(TH.history),
             files=[up.Store.public(f) for f in files])
    BUS.emit("claude_init", session_id="cloud", model=model, cwd=project, tools=len(cp.TOOL_SPECS),
             permission="project sandbox", planner=pl.get("name"))
    pr = planner_prompt(project, "cloud", CLOUD_TOOLS_NOTE)
    system, restarted = pr["system"], TH.ctx.get("before") is not None
    show_briefing(pr)
    tools = cp.ProjectTools(project)
    TH.history.append({"role": "user", "content": up.cloud_content(text + pr["note"] + pr["update"], files)})
    turn_start = len(TH.history) - 1
    t0 = time.time()
    use: list[dict] = []               # one {new, read, write} per request to the model
    files_left = writes_left = 0       # characters the old way would have sent on top (see the Savings tab)

    def book() -> dict:
        """Usage of this turn for its claude_result event, and into the savings ledger."""
        p_in, p_out = float(pl.get("price_in") or 0), float(pl.get("price_out") or 0)
        c = (tin * p_in + tout * p_out) / 1e6
        u = note_turn("cloud", model, use, text=text, t0=t0, cost=c, update=pr["update"], files_chars=files_left,
                      writes_chars=writes_left, estimated=estimated, restarted=restarted, rates=(p_in, p_out, p_in) if p_in else None)
        # tool traffic of a finished turn is not sent again: what the next turn starts with is much smaller
        kept, _ = cb.build_history(TH.history, len(TH.history), shrink=saver("writes"))
        TH.ctx["ctx"] = (len(system) + sum(len(json.dumps(m, ensure_ascii=False)) for m in kept)) // 4
        TH.save_ctx()
        return {**u, "cost": c}
    steps = tin = tout = 0
    estimated = False
    final_text = ""
    max_steps = int(pl.get("max_steps") or 15)
    budget = int(pl.get("turn_budget") or 60000)   # input tokens one turn may spend before it must answer
    wrap_up = False      # budget or step limit reached: one last call without tools
    tight = False        # the provider said the request is too large: send less
    retried = 0
    nudges = 0           # replies that stopped mid-task ("Let me read X:") and were told to go on
    typed_noted = False  # the user was told the model types its tool calls as text
    spare = backup_ready("planner")   # another model can take over: give up on a busy one sooner
    while not TH.stop:
        if steps >= max_steps + nudges or (tin >= budget and not wrap_up):
            if wrap_up:
                BUS.emit("notice", text=f"{pl.get('name')} kept calling tools after it was asked to answer; stopping here.")
                break
            wrap_up = True
            why = (f"{max_steps} tool steps" if steps >= max_steps else f"about {tin // 1000}k input tokens")
            BUS.emit("notice", text=f"{pl.get('name')} used {why} on this turn: asking it to answer now without more tool calls.")
            TH.history.append({"role": "user", "content": f"[Token Orchestrator] This turn has used {why}, its budget. "
                               "Do not call any more tools, and do not type tool calls as text (no <tool_call> or "
                               "<function=...>): the app cannot run them. Answer now with what you have. If you were about to write PLAN.md, "
                               "put the complete plan in your reply instead, starting with a line '# PLAN: <title>' and "
                               "including '## Acceptance check', then end with HANDOFF: offload (the app saves it as "
                               "PLAN.md). If a small edit is already made, end with HANDOFF: check. Otherwise say what is left."})
        steps += 1
        msg = f"cloud-{int(t0 * 1000)}-{steps}"
        BUS.emit("claude_msg_start", msg=msg)
        room, inline = (60_000, 25_000) if tight else (160_000, up.MAX_INLINE_TOTAL)
        att, att_old = up.attached_chars(TH.history, cb.request_start(TH.history), inline)
        # attachments may use the room of a normal request on top: they are what the user asked about
        if not saver("files"):
            att, att_old = att + att_old, 0
        hist, info = cb.build_history(TH.history, turn_start, tight=tight, limit=room, attached=min(att, room // 2),
                                      shrink=saver("writes") or tight)
        if info["dropped"]:
            TH.ctx["refreeze"] = True      # updates in the dropped messages are lost: the next turn briefs anew
        messages = [{"role": "system", "content": system}] + up.expand_history(UP, hist, inline, keep_old=not saver("files"))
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
            for ch in cp.stream_chat(base, key, body, on_open=on_open, timeout=150 if spare else 300):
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
                        if tc.get("extra_content"):   # Gemini thinking models: the thought signature must go back
                            slot["extra"] = tc["extra_content"]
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
                quota = fb.classify(err) == "quota"
                wait = None if quota else retry_wait(err)
                busy = wait is None and not quota and retried < (1 if spare else 3) and bool(re.match(r"HTTP (502|503|504)\b", err) or re.search(
                    r"high demand|overloaded|temporarily unavailable|currently unavailable", err, re.I))
                if busy:   # the provider is busy for a moment: wait and try again
                    wait = 15.0 * (retried + 1)
                if wait is not None:
                    retried, steps = retried + 1, steps - 1
                    BUS.emit("notice", text=f"{pl.get('name')}: " + ("the model is busy right now (" + err.splitlines()[0][:120] + ")"
                             if busy else "per-minute rate limit hit") + f". Waiting {wait:.0f}s, then trying again.")
                    t_end = time.time() + wait
                    while time.time() < t_end and not TH.stop:
                        time.sleep(0.25)
                    continue
            if not TH.stop:
                if steps == 1 and not spare and re.match(r"HTTP (400|404|422)\b", err):   # find out why, in plain words
                    BUS.emit("notice", text=f"{pl.get('name')} refused the request ({err.splitlines()[0]}). Testing the model with a tiny message…")
                    err += "\n\n" + cp.diagnose(base, key, model)
                fail_planner(f"{pl.get('name')} ({model}): {err}", fb.classify(err))
                if steps == 1 and TH.history and TH.history[-1].get("role") == "user":
                    TH.history.pop()  # nothing happened: let the user just send it again
                TH.save_history()
                return None
        except (OSError, ValueError, AttributeError) as e:  # a closed stream after Stop lands here too
            if not TH.stop:
                fail_planner(f"{pl.get('name')} ({model}) stream broke: {type(e).__name__}: {e}", "busy")
                TH.save_history()
                return None
        finally:
            for r in opened:
                if r in TH.streams:
                    TH.streams.remove(r)
        for i in (think_i if text_i is None else None, text_i):
            if i is not None:
                BUS.emit("claude_block_stop", msg=msg, index=i)
        typed_calls = []
        if not calls and out_text:
            rest, typed_calls = text_tool_calls(out_text)
            known = [(n, a) for n, a in typed_calls if n in TOOL_ARG_TYPES]
            if known and not wrap_up:
                # tools are on: run what it typed as if it had used the API's tool calls
                for k, (n, a) in enumerate(known):
                    calls[k] = {"id": f"call_{steps}_{k}_text", "name": n, "args": json.dumps(a), "block": None}
                out_text, typed_calls = rest, []
                if not typed_noted:
                    typed_noted = True
                    BUS.emit("notice", text=f"{pl.get('name')} typed its tool calls as text instead of using the API's "
                             "tool calls. The app reads them and runs them.")
        ordered = [calls[k] for k in sorted(calls)]
        for sl in ordered:
            if sl["block"] is None:  # a call that never got a name still needs a card
                sl["block"], idx = idx, idx + 1
                BUS.emit("claude_block_start", msg=msg, index=sl["block"], kind="tool", name=sl["name"] or "tool", tool_id=sl["id"])
            BUS.emit("claude_block_stop", msg=msg, index=sl["block"])
        pr["commit"]()
        # the old way cut its history at 160k characters, so it cannot have sent more than that
        spare_old = max(0, 160_000 - sum(len(json.dumps(m, ensure_ascii=False)) for m in hist))
        f_old = min(att_old, spare_old)
        files_left, writes_left = files_left + f_old, writes_left + min(info["saved_chars"], spare_old - f_old)
        if usage:
            sent = int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
            det = usage.get("prompt_tokens_details") or usage.get("input_tokens_details") or {}
            hit = min(sent, int(det.get("cached_tokens") or usage.get("prompt_cache_hit_tokens") or 0))
            use.append({"new": sent - hit, "read": hit, "write": 0})
            tin += sent
            tout += int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
        else:
            estimated = True
            use.append({"new": sum(len(json.dumps(m, ensure_ascii=False)) for m in messages) // 4, "read": 0, "write": 0})
            tin += use[-1]["new"]
            tout += (len(out_text) + len(think) + sum(len(sl["args"]) for sl in ordered)) // 4
        BUS.emit("claude_usage", msg=msg, output_tokens=tout)
        amsg: dict = {"role": "assistant", "content": out_text or None}
        if ordered and not TH.stop:
            amsg["tool_calls"] = [{"id": sl["id"], "type": "function",
                                   "function": {"name": sl["name"] or "tool", "arguments": sl["args"] or "{}"},
                                   **({"extra_content": sl["extra"]} if sl.get("extra") else {})} for sl in ordered]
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
            if typed_calls and nudges < 2:
                # a tool call typed as text is no answer: never hand it to the user as the reply
                nudges += 1
                names = ", ".join(sorted({n for n, _ in typed_calls}))
                BUS.emit("notice", text=f"{pl.get('name')} answered with a tool call typed as text ({names}) instead of "
                         + ("the plan. Tools are off for this turn: telling it to write the plan now."
                            if wrap_up else "a real tool call. Telling it to use the tools properly."))
                TH.history.append({"role": "user", "content": (
                    "[Token Orchestrator] Your reply was a tool call typed as text (<tool_call>/<function=...>). "
                    "The app cannot run that. " + ("Tools are off for the rest of this turn. " + PLAN_NOW if wrap_up else
                    "Call the tools through the API's tool calls (available: " + ", ".join(TOOL_ARG_TYPES) + "), "
                    "or answer in plain text."))})
                continue
            if typed_calls:
                rest = text_tool_calls(out_text)[0]
                if not rest:
                    fail_planner((
                        f"{pl.get('name')} ({model}) did not write a plan: after its budget ran out it kept answering with "
                        "tool calls typed as text, which the app cannot run. Nothing was handed to the coder. Ask again, "
                        "raise the turn budget in Settings, or pick a planner model with better tool calling."), "other")
                    TH.save_history()
                    BUS.emit("claude_result", is_error=True, subtype="no_plan", text="The planner did not produce a plan.",
                             **book(), duration_ms=int((time.time() - t0) * 1000), turns=steps, input_tokens=tin,
                             output_tokens=tout, denials=[], estimated=estimated)
                    return None
                out_text = rest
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
    BUS.emit("claude_result", is_error=False, subtype="success", text=final_text, **book(),
             duration_ms=int((time.time() - t0) * 1000), turns=steps, input_tokens=tin, output_tokens=tout,
             denials=[], estimated=estimated)
    return {"result": final_text}


def planner_once(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    """One turn on the active planner. None when it failed (TH.fail says why) or was stopped."""
    files = files or []
    if CFG["planner"].get("kind") == "opencode":
        return opencode_turn(text, project, source, files)
    return cloud_turn(text, project, source, files) if is_cloud() else claude_turn(text, project, source, files)


def planner_turn(text: str, project: str, source: str, files: list[dict] | None = None) -> dict | None:
    """One planner turn. When the planner's provider refuses or fails, the next backup model takes over with a
    handover file and works on the same message (see fallback.py)."""
    files, tried, msg = files or [], set(), text
    if TH.switch_req:      # "Switch now" was pressed while the last step was running
        cand, TH.switch_req = TH.switch_req, None
        q = LIMITS.quota(role_id("planner").split("/", 1)[0])
        old = role_label("planner")
        switch_role("planner", cand, "you switched it", q["resets"] if q else 0)
        msg, source = takeover_text(old, "you switched to another model") + text, "orchestrator"
    while True:
        TH.fail = None
        used = follow_planner()
        res = planner_once(msg, project, source, files)
        if TH.stop:
            return None
        if res is not None:
            watch_credits("planner", project)
            return res
        f = TH.fail
        if not f:
            return None
        if role_id("planner") != used:   # another tab already switched away from the model that just failed
            msg, source = takeover_text(used, fb.KIND_TEXT[f["kind"]]) + text, "orchestrator"
            continue
        cid, old = role_id("planner"), role_label("planner")
        b = LIMITS.block(cid, f["kind"], f["text"], f["until"])
        tried.add(cid)
        TH.pending = text
        cand = next_backup("planner", tried)
        why = fb.KIND_TEXT[f["kind"]]
        if not cand or not backup_cfg()["auto"]:
            write_handover(old, cand["label"] if cand else "the next model", why, text)
            BUS.emit("error", where="planner", text=f["text"])
            credits_event("out", "planner", f"{old}: {why}", (
                f"Automatic switching is off. {cand['label']} can take over with the handover file." if cand else
                "No other free model is available right now, so the request stopped here. " + next_free("planner"))
                + " Everything done so far is in the handover file; nothing is lost.", until=b["until"],
                to=cand["label"] if cand else "")
            return None
        BUS.emit("notice", text=f"{old} stopped: {why}.\n{f['text']}")
        switch_role("planner", cand, why, b["until"], pending=text)
        credits_event("switched", "planner", f"{old}: {why}",
                      f"{cand['label']} took over and is working on the same request. It got a handover file with "
                      f"everything done so far. {old} is tried again {fb.when(b['until'])}.", until=b["until"], to=cand["label"])
        msg, source = takeover_text(old, why) + text, "orchestrator"


# ----------------------------------------------------------------- backup models
LIMITS = fb.Limits(STATE_DIR / "limits.json")
NOTES_PROMPT = (
    fb.NOTES_ASK + ", so another AI model may take over this conversation "
    "soon. Use this reply to write handover notes for it. Do not call any tools, do not change files and do not end "
    "with a HANDOFF line. In at most 400 words, as markdown bullets: what the user wants and any preference they "
    "stated, what is finished, what is half done and where (exact files and functions), decisions made and why, things "
    "that did not work, and the exact next step.")


def backup_cfg() -> dict:
    return {**DEFAULT_CONFIG["backup"], **(CFG.get("backup") or {})}


def set_backup(**kw) -> None:
    CFG["backup"] = {**backup_cfg(), **kw}
    save_config()


def cfg_id(role: str, c: dict) -> str:
    """The id fallback.py knows a planner / coder setting by: provider/model, "claude" or "local"."""
    if role == "planner":
        if c.get("kind") == "opencode":
            return f"zen/{c.get('model') or cp.PRESETS['zen']['model']}"
        return f"{c.get('preset') or 'custom'}/{c.get('model') or ''}" if c.get("kind") == "cloud" else "claude"
    return f"{c.get('preset') or 'custom'}/{ll.model_id(c)}" if c.get("mode") == "cloud" else "local"


def cfg_label(role: str, c: dict) -> str:
    cid = cfg_id(role, c)
    if cid == "claude":
        return "Claude Code"
    if cid == "local":
        return c.get("name") or "the local model"
    preset, model = cid.split("/", 1)
    return f"{model.split('/')[-1].replace(':free', '')} · {cp.PRESETS.get(preset, {}).get('label', preset).split(' (')[0]}"


def role_cfg(role: str) -> dict:
    return CFG["planner" if role == "planner" else "local"]


def role_id(role: str) -> str:
    return cfg_id(role, role_cfg(role))


def role_label(role: str) -> str:
    return cfg_label(role, role_cfg(role))


def cand_cfg(role: str, c: dict) -> dict:
    """The planner / coder settings that make this candidate active."""
    if c.get("home"):
        return dict(c["cfg"])
    p = cp.PRESETS[c["preset"]]
    if role == "planner":
        return {**{k: v for k, v in CFG["planner"].items() if k != "variant"}, "kind": c["kind"], "preset": c["preset"],
                "model": c["model"], "name": c["name"], "color": c["color"], "base_url": p["base_url"],
                "key_env": p["key_env"], "temperature": None, "price_in": 0, "price_out": 0}
    return ll.normalize({**CFG["local"], "mode": "cloud", "preset": c["preset"], "api": p["base_url"],
                         "model": c["model"], "name": f"{c['name']} Coder"[:24], "color": c["color"]})


def why_not(role: str, c: dict) -> str:
    """Why this candidate cannot take over right now ('' when it can)."""
    b = LIMITS.blocked(c["id"])
    if b:
        return f"{fb.KIND_TEXT[b['kind']]}, again {fb.when(b['until'])}"
    if c.get("home"):
        return ""
    if c["preset"] in cp.NO_KEY:
        if not opencode_exe():
            return "OpenCode is not installed"
    elif not (planner_key({"preset": c["preset"]}) if role == "planner" else coder_key({"preset": c["preset"]}))[0]:
        return "no API key saved"
    new = cand_cfg(role, c)
    if same_ai(new, CFG["local"]) if role == "planner" else same_ai(CFG["planner"], new):
        return "in use as the " + ("coder" if role == "planner" else "planner")
    return ""


def home_cand(role: str) -> dict | None:
    """The model you chose in Settings, while a backup stands in for it."""
    h = (backup_cfg()["home"] or {}).get(role)
    return {"home": True, "id": cfg_id(role, h["cfg"]), "label": cfg_label(role, h["cfg"]), "cfg": h["cfg"],
            "until": h.get("until") or 0} if h else None


def next_backup(role: str, skip: set | None = None) -> dict | None:
    if role == "coder" and CFG["local"].get("mode") != "cloud":
        return None        # a coder on your own GPU is never swapped for a cloud one without asking
    b, skip = backup_cfg(), {*(skip or ()), role_id(role)}
    h = home_cand(role)
    for c in [*([h] if h and h["until"] <= time.time() else []), *fb.candidates(role, (b["order"] or {}).get(role))]:
        if c["id"] not in skip and c["id"] not in ((b["off"] or {}).get(role) or []) and not why_not(role, c):
            return c
    return None


def backup_ready(role: str) -> bool:
    return bool(backup_cfg()["auto"] and next_backup(role))


def next_free(role: str) -> str:
    """When the first model that is out can be used again, in words."""
    outs = [(b["until"], c["label"]) for c in [*([home_cand(role)] if home_cand(role) else []), *fb.candidates(role)]
            if (b := LIMITS.blocked(c["id"])) and b["kind"] in ("quota", "busy")]
    cur = LIMITS.blocked(role_id(role))
    if cur:
        outs.append((cur["until"], role_label(role)))
    return f"The first one to try again is {min(outs)[1]}, {fb.when(min(outs)[0])}: send \"continue\" then." if outs else ""


def fail_planner(text: str, kind: str = "", until: float = 0) -> None:
    """The planner's provider or model failed: planner_turn decides what happens next."""
    TH.fail = {"text": text, "kind": kind or fb.classify(text), "until": until}


def takeover_text(old: str, why: str) -> str:
    return (f"[Token Orchestrator] You take over this conversation from {old} ({why}). HANDOVER.md in your briefing holds the "
            "request, what is already done and what is left: read it first and do not redo finished work. "
            "This is the message to carry on with:\n\n")


def write_handover(who: str, to: str, why: str, pending: str = "") -> str:
    """Put state/handover.md together (also kept in state/archive) and return its text."""
    p = TH.project
    text = fb.handover(list(BUS.events), project=p, who=who, to=to, why=why, pending=pending,
                       plan=read_text(Path(p) / "PLAN.md", 30000),
                       git=(git_out(p, "status", "--short") + "\n\n" + git_out(p, "diff", "--stat")) if is_git(p) else "",
                       notes=read_text(tabs.current().notes_path))
    tabs.current().handover_path.write_text(text, encoding="utf-8")
    try:
        (tabs.current().dir / "archive").mkdir(exist_ok=True)
        (tabs.current().dir / "archive" / time.strftime("handover-%Y%m%d-%H%M%S.md")).write_text(text, encoding="utf-8")
    except OSError:
        pass
    return text


ROLE_LOCK = threading.RLock()


def one_role_change(fn):
    def locked(*a, **k):
        with ROLE_LOCK:
            return fn(*a, **k)
    return locked


def follow_planner() -> str:
    """Another tab's backup (or the switch back) changed the planner: this tab's conversation belongs to the old
    model, so hand it over to the new one. Returns the id of the planner this turn runs on."""
    now = role_id("planner")
    was = TH.ctx.get("planner_id")
    if was and was != now and (TH.session_id or TH.history):
        old = TH.ctx.get("planner_label") or was
        text = write_handover(old, role_label("planner"), "the planner was changed in another tab")
        TH.session_id, TH.history = None, []
        TH.save_history()
        TH.handover = text
        TH.ctx = {**cb.fresh_ctx(), "recaps": TH.ctx.get("recaps") or [], "handover": True}
    TH.ctx.update(planner_id=now, planner_label=role_label("planner"))
    TH.save_ctx()
    return now


@one_role_change
def switch_role(role: str, cand: dict, why: str, until: float = 0, pending: str = "") -> None:
    """Make a candidate the active planner or coder. The model chosen in Settings is remembered as "home" and comes
    back at the start of a request once `until` has passed. A new planner starts from the handover file."""
    b = backup_cfg()
    home = dict(b["home"] or {})
    if role == "planner":
        TH.handover = write_handover(role_label(role), cand["label"], why, pending)
        tabs.current().notes_path.unlink(missing_ok=True)      # they are in the handover file now
        TH.session_id, TH.history = None, []    # its own conversation cannot be continued by another model
        TH.save_history()
        TH.ctx = {**cb.fresh_ctx(), "recaps": TH.ctx.get("recaps") or [], "handover": True}
        TH.save_ctx()
    if cand.get("home"):
        home.pop(role, None)
    elif role not in home:
        home[role] = {"cfg": dict(role_cfg(role)), "until": until}
    new = cand_cfg(role, cand)
    CFG["planner" if role == "planner" else "local"] = new
    set_backup(home=home)
    if role == "planner":
        BUS.emit("planner", **planner_info(), switched=True, backup=not cand.get("home"))
        tabs.spawn(BOOT.check_planner).start()
    else:
        BUS.emit("local", **local_info(), restarted=False, backup=not cand.get("home"))
        tabs.spawn(BOOT.check_atomic).start()


def forget_backup(role: str, old: dict) -> None:
    """Another model was picked in Settings: it is the new home, and it gets a fresh chance."""
    if cfg_id(role, old) == role_id(role):
        return      # only a name, colour or build command changed
    home = dict(backup_cfg()["home"] or {})
    if home.pop(role, None):
        set_backup(home=home)
    LIMITS.clear(role_id(role))


def credits_event(level: str, role: str, title: str, text: str, **kw) -> None:
    """The popup about free credits: low | out | switched | back."""
    BUS.emit("credits", level=level, role=role, title=title, text=text, handover=tabs.current().handover_path.exists(),
             pending=bool(TH.pending), **kw)


@one_role_change
def settle_roles() -> None:
    """Start of a request: go back to the models chosen in Settings once their credits are back, and do not start on
    a model that is known to be out."""
    for role in ("planner", "coder"):
        if role == "coder" and CFG["local"].get("mode") != "cloud":
            continue
        h, old = home_cand(role), role_label(role)
        if h and h["until"] <= time.time() and not LIMITS.blocked(h["id"]):
            other = CFG["local"] if role == "planner" else CFG["planner"]
            if same_ai(h["cfg"], other) if role == "planner" else same_ai(other, h["cfg"]):
                continue
            switch_role(role, h, "its credits are back")
            credits_event("back", role, f"Back on {h['label']}", f"{h['label']} can be used again, so it took over from {old}"
                          + (" with a handover file." if role == "planner" else "."))
            continue
        out = LIMITS.blocked(role_id(role))
        if out and backup_cfg()["auto"] and (cand := next_backup(role)):
            why = fb.KIND_TEXT[out["kind"]]
            switch_role(role, cand, why, out["until"])
            credits_event("switched", role, f"{old}: {why}", f"{cand['label']} takes this request. {old} is tried again "
                          f"{fb.when(out['until'])}.", until=out["until"], to=cand["label"])


def watch_credits(role: str, project: str) -> None:
    """After a turn that worked: is the provider's quota nearly used up? Then say so and, for the planner, spend one
    more reply on handover notes while the model can still answer."""
    preset = role_id(role).split("/", 1)[0]
    if preset == "openrouter":
        q = fb.openrouter_quota(planner_key({"preset": preset})[0])
        if q:
            LIMITS.note(preset, *q)
    low = LIMITS.low(preset)
    if not low or TH.stop:
        return
    label, pct = role_label(role), round(low["used"] * 100)
    noted = False
    if role == "planner":
        BUS.emit("notice", text=f"{label}: {pct}% of the {low['label']} is used. Asking it for handover notes while it can still answer.")
        keep, TH.fail = TH.fail, None
        res = planner_once(NOTES_PROMPT, project, "orchestrator", [])
        TH.fail = keep
        if res and (res.get("result") or "").strip():
            noted = True
            tabs.current().notes_path.write_text(res["result"], encoding="utf-8")
            write_handover(label, "the next model", f"{pct}% of its {low['label']} used")
    cand = next_backup(role)
    auto = backup_cfg()["auto"]
    credits_event("low", role, f"{label}: {pct}% of the {low['label']} is used", (
        ("It wrote handover notes for the next model. " if noted else "")
        + f"The limit resets {fb.when(low['resets'])}. "
        + (f"{cand['label']} takes over by itself when it runs out, or switch now." if cand and auto else
           f"Automatic switching is off: {cand['label']} is ready when you want it." if cand else
           "No backup model is available right now: see Settings > Backups.")),
        until=low["resets"], pct=pct, to=cand["label"] if cand else "")


def offload(project: str, run_no: int) -> tuple[int, str, str]:
    """run_offload, with the next backup coder finishing the same plan when the coder's provider fails."""
    tried: set[str] = set()
    try:
        while True:
            TH.coder_fail = None
            used = role_id("coder")
            code, summary, tail = run_offload(project, run_no)
            f = TH.coder_fail
            if TH.stop or not f:
                if not TH.stop:
                    watch_credits("coder", project)
                return code, summary, tail
            if role_id("coder") != used:   # another tab already switched coders: finish the plan with that one
                continue
            cid, old = role_id("coder"), role_label("coder")
            b = LIMITS.block(cid, f["kind"], f["text"], f["until"])
            tried.add(cid)
            why = fb.KIND_TEXT[f["kind"]]
            cand = next_backup("coder", tried)
            if not cand or not backup_cfg()["auto"]:
                BUS.emit("error", where="offload", text=f"{f['text']}\nEdits made so far are kept; the plan is not finished.")
                TH.pending = (f"[Token Orchestrator] The coder {old} stopped before PLAN.md was finished ({why}). Edits it made are "
                              "kept. Check what is left with a look at the changed files, rewrite PLAN.md for the missing part "
                              "and end with HANDOFF: offload.")
                credits_event("out", "coder", f"{old}: {why}", (
                    f"Automatic switching is off. {cand['label']} can finish the plan." if cand else
                    "No other free coder is available right now, so the plan is not finished. " + next_free("coder"))
                    + " Its edits so far are kept.", until=b["until"], to=cand["label"] if cand else "")
                return 7, summary, tail
            BUS.emit("notice", text=f"{old} stopped: {why}.\n{f['text']}")
            note = tabs.current().dir / "context" / f"coder_handover-{int(time.time())}.md"
            note.parent.mkdir(parents=True, exist_ok=True)
            for o in note.parent.glob("coder_handover-*.md"):
                o.unlink(missing_ok=True)
            sg = [] if is_git(project) else shadow_git(project)
            note.write_text(
                f"# You take over a plan another coder ({old}) started\nIt stopped before it was done ({why}). PLAN.md is still the plan to "
                "finish. Before editing a file, read it: steps may already be done, and the last file it touched may be half "
                "finished. Do not undo or repeat work that is there; do the steps that are missing.\n\n## Changes in the project so far\n```\n"
                + fb.clip(git_out(project, *sg, "status", "--short") + "\n\n" + git_out(project, *sg, "diff", "--stat"), 4000) + "\n```\n", encoding="utf-8")
            TH.coder_note = str(note)
            switch_role("coder", cand, why, b["until"])
            credits_event("switched", "coder", f"{old}: {why}", f"{cand['label']} took over and finishes the same plan; edits made so far "
                          f"are kept. {old} is tried again {fb.when(b['until'])}.", until=b["until"], to=cand["label"])
    finally:
        TH.coder_note = ""


def backup_info() -> dict:
    b, roles = backup_cfg(), {}
    for role in ("planner", "coder"):
        cur, h = role_id(role), home_cand(role)
        rows = [{"id": c["id"], "label": c["label"], "note": c["note"], "grade": c["grade"], "current": c["id"] == cur,
                 "on": c["id"] not in ((b["off"] or {}).get(role) or []), "why": "" if c["id"] == cur else why_not(role, c)}
                for c in fb.candidates(role, (b["order"] or {}).get(role))]
        roles[role] = {"current": role_label(role), "current_id": cur, "home": h["label"] if h else "",
                       "home_back": fb.when(max(h["until"], (LIMITS.blocked(h["id"]) or {}).get("until", 0))) if h else "",
                       "next": (next_backup(role) or {}).get("label", ""), "list": rows,
                       "local": role == "coder" and CFG["local"].get("mode") != "cloud"}
    quotas = [{"id": k, "name": "Claude Code" if k == "claude" else cp.PRESETS.get(k, {}).get("label", k), "used": q["used"],
               "label": q["label"], "resets": fb.when(q["resets"])} for k in ("claude", "openrouter") if (q := LIMITS.quota(k))]
    return {"auto": bool(b["auto"]), "roles": roles, "quotas": quotas, "handover": tabs.current().handover_path.exists(), "pending": bool(TH.pending)}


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


def limit_text(who: str, resets: float = 0) -> str:
    """What to tell the user when a free quota ran out in the middle of a run (the credits popup says what happens next)."""
    when = f" OpenCode's next try would be {time.strftime('%a %H:%M', time.localtime(resets))}." if resets > time.time() else ""
    return f"{who} was refused: the free usage limit is used up.{when}"


def zen_probe(model: str, timeout: int = 150) -> str:
    """Test an OpenCode Zen free model the only way it can be used: one tiny `opencode run` in an empty folder."""
    exe = opencode_exe()
    if not exe:
        raise cp.ApiError("opencode is not on PATH")
    with tempfile.TemporaryDirectory(prefix="to-zen-") as d:
        try:
            # stdin closed: `opencode run` otherwise waits to read more prompt text from an open pipe
            r = subprocess.run([exe, "run", "--print-logs", "--log-level", "ERROR", "-m", f"opencode/{model}",
                                "Reply with the single word OK."], cwd=d,
                               stdin=subprocess.DEVNULL, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
                               creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except subprocess.TimeoutExpired as e:
            log = e.stderr or ""
            if live_coder.LIMIT_RE.search(log.decode("utf-8", "replace") if isinstance(log, bytes) else log):
                raise cp.ApiError(f"opencode/{model}: OpenCode Zen's free usage limit is used up for now") from None
            raise cp.ApiError(f"opencode/{model} did not answer within {timeout}s (Zen may be busy)") from None
    clean = lambda t: re.sub(r"\x1b\[[0-9;]*m", "", t or "").strip()
    out, err = clean(r.stdout), clean(r.stderr)   # the reply is on stdout; opencode's own status lines on stderr
    if r.returncode != 0 or not out:
        raise cp.ApiError(f"opencode/{model}: " + ((err or out).splitlines()[-1] if (err or out) else f"exit {r.returncode}")[:300])
    return out.splitlines()[-1][:80]


def run_offload(project: str, run_no: int) -> tuple[int, str, str]:
    ps1 = CFG["offload_ps1"]
    if not Path(ps1).exists():
        BUS.emit("error", where="offload", text=f"offload.ps1 not found at {ps1}")
        return 2, "", ""
    lc = CFG["local"]
    BUS.emit("offload_start", run=run_no, project=project, coder=lc.get("name"), model=ll.model_id(lc))
    TH.offload_project = project
    cloud = lc.get("mode") == "cloud"
    clash = same_ai(CFG["planner"], lc)
    if clash:
        BUS.emit("error", where="offload", text=clash + " (Settings > Local coder)")
        return 2, "", ""
    if cloud and not coder_key(lc)[0] and lc.get("preset") not in cp.NO_KEY:
        TH.coder_fail = {"kind": "key", "until": 0, "text": f"{lc.get('name')} is set to a cloud AI but has no API key: "
                         "add it in Settings > Local coder"}
        return 2, "", ""
    if not cloud and not local_online():   # the model server may have been closed since the app started
        BUS.emit("offload_line", kind="status", text=f"starting the local model ({LOCAL.describe(lc)})…")
        ok, detail = ensure_local(lc, lambda t: None, CFG.get("atomic_exe", ""), stop_flag=lambda: TH.stop)
        BUS.emit("offload_line", kind="status" if ok else "fail", text=detail)
    oc_path, oc_model = coder_config(lc)
    cmd = ["powershell", "-NoProfile", "-File", ps1, "-Project", project,
           "-Model", oc_model, "-Api", ll.api_url(lc)]
    if lc["mode"] != "atomic":
        cmd.append("-NoAutostart")
    if cloud:
        cmd.append("-NoModelCheck")
    env = coder_env(lc)
    env["OPENCODE_CONFIG"] = str(oc_path)
    # live view: offload.ps1 attaches to the app's own `opencode serve`, whose event stream we follow
    tap = None
    if CFG.get("live_coder", True):
        url, err = OCSERVE.ensure(opencode_exe(), oc_path, env, quiet=CFG["coder_background"])
        if url:
            cmd += ["-Attach", url]
            tap = live_coder.LiveTap(url, project, BUS.emit)
        elif err:
            BUS.emit("offload_line", kind="status", text=f"live view off for this run ({err})")
    # speed / prompt meter reads llama-server's /slots: only for a local server
    meter = None if cloud else live_coder.Meter(ll.api_url(lc), LOCAL.log_path if LOCAL.owned() else None, BUS.emit)
    try:
        p = background.popen(cmd, quiet=CFG["coder_background"], cwd=project, env=env, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                             creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except OSError as e:
        BUS.emit("error", where="offload", text=f"could not start offload.ps1: {e}")
        return 2, "", ""
    TH.procs.append(p)
    if tap:
        told = threading.Event()

        def on_limit(hit: dict) -> None:
            if TH.stop or told.is_set():
                return
            told.set()
            TH.coder_fail = {"kind": hit.get("kind") or "quota", "until": hit["next"], "text": (
                f"{lc.get('name')} ({ll.model_id(lc)}) keeps failing: {hit['message']}" if hit.get("kind") else
                limit_text(f"{lc.get('name')} ({ll.model_id(lc)})", hit["next"]))}
            kill_tree(p)   # offload.ps1 first: otherwise it would run the check and start a repair attempt
            tap.abort()
        on_limit = tabs.bound(on_limit)   # called from the tap's own thread
        tap.on_limit = on_limit
        tap.give_up = cloud and backup_ready("coder")   # another coder is ready: do not wait through endless retries
        if tap.limit:      # it came before the callback was set
            on_limit(tap.limit)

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
    tabs.spawn(poll_git).start()

    summary: list[str] = []
    in_summary = False
    api_err = ""        # the provider's error the coder's last pass ended on ('' once it works again)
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
            if b.startswith("! error:"):
                api_err = "" if re.search(r"abort", b, re.I) else b[8:].strip()   # aborted = our own loop guard or Stop
            elif kind in ("think", "say", "edit", "read", "tool"):
                api_err = ""
            BUS.emit("offload_line", kind=kind, text=body[:4000])
    p.wait()
    stop_poll.set()
    if meter:
        meter.stop()
    if tap:
        if TH.stop:
            tap.abort()   # killing the attached client does not stop the session inside opencode serve
        tap.stop()
    TH.offload_project = ""
    if p in TH.procs:
        TH.procs.remove(p)
    code = 7 if tap and tap.limit and not TH.stop else p.returncode
    if cloud and api_err and code != 0 and not TH.stop and not TH.coder_fail:
        TH.coder_fail = {"kind": fb.classify(api_err), "until": 0, "text": f"{lc.get('name')} ({ll.model_id(lc)}): {api_err}"}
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
        p = background.popen(f'cmd /d /s /c "{cmd}"' if os.name == "nt" else ["sh", "-c", cmd],
                             quiet=CFG["coder_background"], cwd=project,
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


PLAN_IN_REPLY = re.compile(r"(?msi)^[ \t]*#[ \t]*PLAN\b.*?(?=^\s*\**\s*HANDOFF:|\Z)")


def plan_from_reply(reply: str) -> str:
    """A complete plan the planner typed into its reply instead of writing PLAN.md ('' when there is none)."""
    m = PLAN_IN_REPLY.search(reply or "")
    if not m:
        return ""
    body = m.group(0).strip()
    fences = list(re.finditer(r"(?m)^[ \t]*```.*$", body))
    if len(fences) % 2:            # the plan as a whole was in a code block that began above it
        body = (body[:fences[-1].start()] + body[fences[-1].end():]).strip()
    return body + "\n" if re.search(r"(?mi)^\s*##\s*Acceptance check", body) and plan_check(body) else ""


TASK_LINE = re.compile(r"(?mi)^([ \t>*-]*Current task:\**)[^\r\n]*")


def set_current_task(project: str, task: str) -> bool:
    """Write the "Current task:" line of STATE.md; False when the file has none (then there is nothing to keep)."""
    p = Path(project) / "STATE.md"
    try:
        old = p.read_bytes().decode("utf-8")
        new, n = TASK_LINE.subn(lambda m: f"{m.group(1)} {task}", old, count=1)
        if n and new != old:
            p.write_bytes(new.encode("utf-8"))
            BUS.emit("file_touch", agent="claude", path="STATE.md", op="write", via="orchestrator")
        return bool(n)
    except (OSError, UnicodeDecodeError):
        return False


def plan_title(plan_text: str) -> str:
    m = re.search(r"(?mi)^[ \t]*#[ \t]*PLAN\b[ \t]*[:\-–—]?[ \t]*(.*)$", plan_text)
    return (m.group(1).strip().rstrip(".") if m else "")[:160]


def remember_request(text: str, res: dict | None, since: int, good: bool | None) -> None:
    """Keep a recap of the request for a later fresh conversation, and note whether its work is finished."""
    if not res or TH.stop:
        return
    reply = cb.UPDATE_RE.sub("", res.get("result") or "").strip()
    files = list(dict.fromkeys(e["path"] for e in BUS.events if e["seq"] > since and e["type"] == "file_touch"
                               and e.get("op") == "write"))
    if not reply:
        return
    TH.ctx["recaps"] = ((TH.ctx.get("recaps") or []) + [
        {"ask": cb.clip(text, 700), "reply": cb.clip(reply, 1500), "files": files[:15]}])[-4:]
    open_end = bool(HANDOFF_RE.search(reply) or CHECK_RE.search(reply)) or "?" in reply[-400:]
    # finished = something was changed, it passed, and the planner is not waiting for an answer
    TH.ctx["finished"] = bool(files) and good is not False and not open_end and not res.get("is_error")
    # a question only: nothing changed, built or checked, and nothing is waiting (see cb.is_finished)
    TH.ctx["answered"] = not files and good is None and not open_end and not res.get("is_error")
    TH.save_ctx()


def run_message(text: str, source: str = "user", files: list[dict] | None = None) -> None:
    project = TH.project
    TH.stop = False
    start_ev = BUS.emit("run_start", project=project, text=text if source == "user" else "")
    TH.req = {"id": start_ev["seq"], "ask": text}
    good = None         # did the last coder run / check of this request pass?
    res = None
    try:
        if source == "user":
            TH.pending = ""
        TH.switch_req = None
        settle_roles()
        kind = CFG["planner"].get("kind") or "claude"
        c = TH.ctx
        idle = time.time() - (c.get("last_t") or 0)
        c["finished"] = cb.is_finished(c, idle)
        if source == "user" and not files and text.lstrip().startswith("/"):
            pass                       # a slash command is about the conversation as it is
        elif (TH.session_id or TH.history) and (
                saver("fresh" if idle > cb.CACHE_TTL_S else "mid") and cb.claude_due(c, idle, CFG["fresh_context"], claude_rates())
                if kind == "claude" else
                saver("fresh") and cb.reset_due(kind, c["ctx"], idle, c.get("finished"), CFG["fresh_context"])):
            TH.rotate()
        c["finished"] = c["answered"] = False
        build = project_build(project)
        start_snap = git_changed(project) if build else {}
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
                in_reply = saver("plan")
                if stale or in_reply:
                    typed = plan_from_reply(reply)
                    if typed and in_reply:       # as it was asked to: the step to write the file was not needed
                        plan.write_text(typed, encoding="utf-8")
                        BUS.emit("file_touch", agent="claude", path="PLAN.md", op="write", via="orchestrator")
                        if stale:
                            credit_step("plan")
                    elif not stale:
                        pass
                    elif typed:   # the plan is in the reply (often after the token budget took the tools away): save it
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
                                           + ("Type the whole plan for THIS request into your reply ('# PLAN: <title>', " if in_reply
                                              else "Write the plan for THIS request to PLAN.md with write_file (title, ")
                                           + "files, steps, constraints, ## Acceptance check), then end with "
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
                if code == 0 and build and " ".join(cmd.split()) == " ".join(build.split()):
                    built_snap = git_changed(project)
                    built_tail = tail
                ok = good = code == 0
                by_app = ok and saver("state")
                tidy = by_app and set_current_task(project, "none.")
                res = planner_turn(f"[Token Orchestrator] The app ran the acceptance check itself: {cmd}\n"
                                   f"Exit {code} ({'PASS' if ok else 'FAIL'}).\nLast lines of output:\n{tail or '(no output)'}\n\n"
                                   + ("It builds. Report to the user in two or three sentences. No tool calls." if by_app else
                                      "It builds. Set \"Current task: none.\" in STATE.md and report to the user in two or "
                                      "three sentences. No other tool calls." if ok else
                                      f"Checks left for this request: {3 - checks}. Fix the cause with a small edit and end "
                                      "with HANDOFF: check again, or write a full plan and end with HANDOFF: offload, or "
                                      "report the problem to the user."), project, "orchestrator")
                if tidy and res:
                    credit_step("state", out=200, new=300)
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
            if saver("state") and plan_title(plan_text):
                set_current_task(project, plan_title(plan_text) + ".")
            code, summary, tail = offload(project, runs)
            if TH.stop or code == 7:   # 7: quota used up, already reported; another run would hit it again
                break
            after = file_sigs(project, want)
            untouched = [f for f in want if before[f] == after[f]]
            good = code == 0 and not untouched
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
            by_app = good and saver("state")
            tidy = by_app and set_current_task(project, "none.")
            msg += ("\nIt passed, and the app has cleared the current task in STATE.md. Report to the user in two or three "
                    "sentences, without tool calls: what changed, the check result, and any decision needed." if by_app else
                    f"\nOffload runs left for this request: {left}. "
                    + ("If it failed, re-plan once (rewrite PLAN.md, end with HANDOFF: offload) or fix directly. "
                       if left > 0 else "No runs left: fix directly with small edits or report. ")
                    + "Then report to the user: what changed, the check result, and any decision needed.")
            res = planner_turn(msg, project, "orchestrator")
            if tidy and res:
                credit_step("state", out=200, new=300)
        # the project's output is always rebuilt after code changed, whatever check the planner chose
        if build and not TH.stop:
            now = git_changed(project)
            changed = code_changed(start_snap, now)
            if changed and (built_snap is None or code_changed(built_snap, now)):
                BUS.emit("notice", text=f"Code changed in this request ({', '.join(changed)}). Running the project's "
                         f"build so its output is up to date: {build}")
                code, tail = run_check(project, build, title="Build after changes")
                good = code == 0
                if code != 0:
                    built_tail = None   # the output on disk is not from the final code
                    if not TH.stop:
                        BUS.emit("error", where="build", text=f"The build after changes failed (exit {code}): {build}\n\n{tail}")
                elif code == 0:
                    built_tail = tail
            if built_tail is not None and not TH.stop:   # the final build passed: show the file it made
                announce_output(project, build, built_tail, run_t0)
        remember_request(text, res, start_ev["seq"], good)
        if res and not TH.stop and cb.notify_due(TH.ctx, CFG["fresh_context"]):
            TH.ctx["notified"] = True
            TH.save_ctx()
            BUS.emit("fresh_hint", tokens=TH.ctx["ctx"])
    except Exception as e:  # surface, never die silently
        BUS.emit("error", where="orchestrator", text=f"{type(e).__name__}: {e}")
    finally:
        if TH.switch_req:      # "Switch now" came after the last planner step
            cand, TH.switch_req = TH.switch_req, None
            q = LIMITS.quota(role_id("planner").split("/", 1)[0])
            switch_role("planner", cand, "you switched it", q["resets"] if q else 0)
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
        tabs.spawn(self.run, name="boot").start()
        return True

    def run(self) -> None:
        try:
            self.set("server", "ok", "listening on 127.0.0.1")
            jobs = [tabs.spawn(f) for f in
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
        if CFG["planner"].get("kind") == "opencode":
            return self.check_opencode_planner()
        return self.check_cloud() if is_cloud() else self.check_claude()

    def check_opencode_planner(self) -> None:
        model = CFG["planner"].get("model") or ""
        if not opencode_exe():
            return self.set("planner", "fail", "opencode is not on PATH (npm i -g opencode-ai)")
        self.set("planner", "working", "checking OpenCode Zen…")
        try:
            have = cp.list_models(cp.PRESETS["zen"]["base_url"], "", timeout=15)
        except Exception as e:
            return self.set("planner", "warn", f"could not reach OpenCode Zen ({str(e).splitlines()[0][:200]})")
        if model not in have:
            return self.set("planner", "warn", f"{model} is not in OpenCode Zen's model list any more: pick another in Settings")
        self.set("planner", "ok", f"opencode/{model} · free, no key")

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
        if lc.get("mode") == "cloud":
            if LOCAL.owned():
                LOCAL.stop()   # a cloud coder needs no llama-server: free the GPU
            key = coder_key(lc)[0]
            if not key and lc.get("preset") not in cp.NO_KEY:
                return self.set("atomic", "fail", "no API key for the cloud coder: add it in Settings > Local coder")
            try:
                have = cp.list_models(ll.api_url(lc), key)
            except Exception as e:
                return self.set("atomic", "fail", f"{ll.api_url(lc)}: {str(e).splitlines()[0][:300]}")
            want = ll.model_id(lc)
            clash = same_ai(CFG["planner"], lc)
            if clash:
                return self.set("atomic", "fail", clash + " in Settings > Local coder")
            if have and want not in have:
                return self.set("atomic", "warn", f"{want} is not in this provider's model list; pick one in Settings > Local coder")
            return self.set("atomic", "ok", f"{want.split('/')[-1]} · {local_info()['runner']}")
        ok, detail = ensure_local(lc, lambda t: self.set("atomic", "working", t), CFG.get("atomic_exe", ""))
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
                    oc_path, _ = coder_config(CFG["local"])
                    OCSERVE.ensure(path, oc_path, coder_env(CFG["local"]))
                except Exception:
                    pass
            tabs.spawn(warm).start()

    def check_offload(self) -> None:
        p = Path(CFG["offload_ps1"])
        self.set("offload", "ok", str(p)) if p.exists() else self.set("offload", "fail", f"missing: {p}")

    def check_project(self) -> None:
        self.set("project", *project_status(TH.project))


def project_status(p: str) -> tuple[str, str]:
    if not p or not Path(p).is_dir():
        return "fail", "no project folder selected"
    bs = brain_status(p)
    if bs["missing"]:
        return "warn", f"{Path(p).name}: no {' / '.join(bs['missing'])} yet (the app offers to create them)"
    return "ok", Path(p).name


BOOT = Boot()


# ----------------------------------------------------------------- tabs
def open_tab(tab_id: int, project: str = "") -> tabs.Tab:
    t = tabs.Tab(tab_id, STATE_DIR, project)
    t.bus = Bus(t.dir, (tab_id - 1) * tabs.SEQ_STEP)
    tabs.run_in(t, _fill_tab, t)
    tabs.TABS[tab_id] = t
    return t


def _fill_tab(t: tabs.Tab) -> None:
    t.th = Thread()
    t.ocserve = live_coder.OcServe(t.dir)
    t.brain = BrainWatcher(t)


def start_tab(t: tabs.Tab) -> None:
    def announce():
        if TH.project and not any(e["type"] == "project" for e in BUS.events):
            BUS.emit("project", path=TH.project, git=is_git(TH.project))
    tabs.run_in(t, announce)
    t.brain.start()


def each_tab(fn) -> list:
    return [tabs.run_in(t, fn) for t in list(tabs.TABS.values())]


def project_taken(path: str) -> bool:
    """Is the folder open in another tab? Two runs in one folder would overwrite each other's PLAN.md."""
    key = os.path.normcase(os.path.normpath(path))
    return any(t.th.project and os.path.normcase(os.path.normpath(t.th.project)) == key
               for t in list(tabs.TABS.values()))


def tab_list() -> dict:
    return {"max": tabs.MAX_TABS, "projects": CFG["projects"],
            "tabs": [{"id": t.id, "project": t.th.project or "", "busy": t.th.busy} for t in list(tabs.TABS.values())]}


TAB_LOCK = threading.Lock()


def add_tab(project: str) -> tuple[dict, int]:
    if not project or not Path(project).is_dir():
        return {"error": f"not a folder: {project}"}, 400
    project = str(Path(project).resolve())
    with TAB_LOCK:
        if len(tabs.TABS) >= tabs.MAX_TABS:
            return {"error": f"at most {tabs.MAX_TABS} tabs"}, 409
        if project_taken(project):
            return {"error": f"{Path(project).name} is already open in a tab"}, 409
        if project not in CFG["projects"]:
            CFG["projects"].insert(0, project)
            save_config()
        tab_id = next(i for i in range(1, tabs.MAX_TABS + 1) if i not in tabs.TABS)
        t = open_tab(tab_id, project)

        def fresh():   # a folder left by a closed tab: nothing of its conversation carries over
            TH.project = project
            TH.forget()
            BUS.reset()
        tabs.run_in(t, fresh)
        start_tab(t)
        tabs.save_list(STATE_DIR)
    return {"ok": True, "id": tab_id, **tab_list()}, 200


def close_tab(tab_id) -> tuple[dict, int]:
    with TAB_LOCK:
        t = tabs.TABS.get(tab_id if isinstance(tab_id, int) else 0)
        if not t:
            return {"error": "no such tab"}, 404
        if len(tabs.TABS) == 1:
            return {"error": "the last tab stays open"}, 409

        def shut():
            if not Handler.stop_run():
                return False
            t.brain.dead = True
            t.ocserve.stop()
            TH.forget()
            BUS.reset()   # archives the thread
            return True
        if not tabs.run_in(t, shut):
            return {"error": "the running request did not stop; try again"}, 409
        del tabs.TABS[t.id]
        tabs.save_list(STATE_DIR)
    return {"ok": True, **tab_list()}, 200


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
        q = parse_qs(u.query)
        asked = self.headers.get("X-Tab") or (q.get("tab") or [""])[0]
        if asked and not tabs.use(asked) and u.path.startswith("/api/"):
            return self._json({"error": "this tab was closed"}, 404)
        if u.path == "/api/tabs":
            return self._json(tab_list())
        if u.path == "/api/events":
            return self.sse(u)
        if u.path == "/api/state":
            return self._json(self.state())
        if u.path == "/api/brain":
            return self._json({"files": BRAIN.snapshot()})
        if u.path == "/api/keys":   # asked when the app opens: the keys the planner and coder need
            return self._json({"keys": keys_needed(), "confirmed": bool(CFG.get("keys_confirmed"))})
        if u.path == "/api/planner":
            return self._json({**planner_info(), "presets": cp.free_presets("planner"),
                               "opencode_models": cp.FREE_MODELS["zen"], "opencode_ok": bool(opencode_exe()),   # only completely free providers
                               "project": TH.project, "build_after": project_build(TH.project)})
        if u.path == "/api/backup":
            return self._json(backup_info())
        if u.path == "/api/savings":
            fc = CFG["fresh_context"]
            return self._json({**SAVINGS.summary(BUS.thread_id()), "limits": fc, "group": saver_group(),
                               "settings": CFG["savers"][saver_group()],
                               "kind": CFG["planner"].get("kind") or "claude", "context": TH.ctx.get("ctx") or 0,
                               "finished": bool(TH.ctx.get("finished")),
                               "lean": bool(TH.ctx.get("lean")), "open": bool(TH.session_id or TH.history),
                               "own_limits": any(fc.get(k) != cb.DEFAULTS[k] for k in ("claude", "claude_idle")),
                               "progress": cb.claude_progress(TH.ctx, claude_rates())})
        if u.path == "/api/handover":
            return self._json({"text": read_text(tabs.current().handover_path), "path": str(tabs.current().handover_path)})
        if u.path == "/api/outside":
            return self._json(OUTSIDE.snapshot())
        if u.path == "/api/local":
            return self._json({**local_info(), "detected_servers": ll.find_llama_servers(),
                               "detected_models": ll.find_models(), "default_args": ll.DEFAULT_ARGS,
                               # only completely free providers; the default model is the first coder-grade one
                               "presets": {k: {**{x: v.get(x, "") for x in ("label", "base_url", "key_env", "no_key")},
                                               "model": next((m["id"] for m in v["free_models"] if m["role"] == "coder"),
                                                             v["free_models"][0]["id"]),
                                               "free_models": v["free_models"]}
                                           for k, v in cp.free_presets().items()},
                               "planner_keys": [k for k in cp.PRESETS if k != "custom" and planner_key({"preset": k})[0]],
                               "planner": {"kind": CFG["planner"].get("kind"), "preset": CFG["planner"].get("preset") or "custom",
                                           "base_url": planner_base(CFG["planner"]), "model": CFG["planner"].get("model") or ""}})
        if u.path == "/api/context":
            if not TH.project or not Path(TH.project).is_dir():
                return self._json({"items": [], "tokens": 0})
            pack = context_pack(TH.project, CFG["planner"].get("kind") or "claude")
            return self._json({k: v for k, v in pack.items() if k not in ("text", "sections")})
        if u.path == "/api/dictation":
            return self._json(dictation_info())
        if u.path == "/api/brain_status":
            return self._json(brain_status(TH.project))
        if u.path.startswith("/api/upload/"):
            return self.serve_upload(u.path)
        if u.path == "/api/tree":   # the project's files (git's list: tracked + untracked, not ignored), for the solar view's sky
            if not TH.project or not Path(TH.project).is_dir():
                return self._json({"project": TH.project or "", "files": []})
            return self._json({"project": TH.project, "files": project_files(TH.project, 3000)})
        if u.path == "/api/plan":
            return self._json({"text": read_text(Path(TH.project) / "PLAN.md", 30000) if TH.project else ""})
        path = u.path.lstrip("/")
        if u.path in ("/", ""):   # the tab strip; each of its frames is the app for one tab
            path = "index.html" if asked else "tabs.html"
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

    def transcribe(self, n: int):
        """Raw recorded audio (the page's MediaRecorder clip) -> {"text": ...} from Groq's Whisper."""
        if n <= 0:
            return self._json({"error": "no audio recorded"}, 400)
        if n > MAX_AUDIO:
            self.rfile.read(n)
            return self._json({"error": "recording too long for one dictation (the limit is 24 MB)"}, 413)
        audio = self.rfile.read(n)
        try:
            return self._json({"text": transcribe_audio(audio, self.headers.get("Content-Type") or "")})
        except DictationError as e:
            return self._json({"error": str(e)}, e.code)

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
        boot = BOOT.snapshot()
        if boot["done"]:   # the project row is this tab's own
            for i in boot["items"]:
                if i["id"] == "project":
                    i["status"], i["detail"] = project_status(TH.project)
            boot["ok"] = all(i["status"] == "ok" for i in boot["items"])
        return {"busy": TH.busy, "any_busy": any(t.th.busy for t in list(tabs.TABS.values())), "project": TH.project, "projects": CFG["projects"],
                "session_id": TH.session_id, "seq": BUS.seq, "atomic": local_online(), "local": local_info(),
                "claude_exe": Path(CFG["claude_exe"]).exists(), "offload": Path(CFG["offload_ps1"]).exists(),
                "max_offload_runs": CFG["max_offload_runs"], "boot": boot, "planner": planner_info()}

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
        asked = self.headers.get("X-Tab")
        if asked and not tabs.use(asked):
            self.rfile.read(n)
            return self._json({"error": "this tab was closed"}, 404)
        if urlparse(self.path).path == "/api/upload":
            return self.upload(n)
        if urlparse(self.path).path == "/api/transcribe":
            return self.transcribe(n)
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
            tabs.spawn(run_message, text, "user", files).start()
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
            tabs.spawn(run_message, brain_init_prompt(wanted), "orchestrator").start()
            return self._json({"ok": True, "files": wanted})
        if u == "/api/demo":
            with TH.lock:
                if TH.busy:
                    return self._json({"error": "a run is already going"}, 409)
                TH.busy = True
            TH.stop = False
            tabs.spawn(run_demo).start()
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
        if u == "/api/tabs":
            if body.get("action") == "add":
                res, code = add_tab((body.get("project") or "").strip().strip('"'))
            else:
                res, code = close_tab(body.get("id"))
            return self._json(res, code)
        if u == "/api/stop":
            def stop():
                TH.stop = True
                for p in list(TH.procs):
                    kill_tree(p)
                for r in list(TH.streams):
                    try:
                        r.close()
                    except Exception:
                        pass
                BUS.emit("notice", text="Stopped by you.")
            if body.get("all"):
                each_tab(lambda: stop() if TH.busy else None)
            else:
                stop()
            return self._json({"ok": True})
        if u == "/api/fresh":      # the button of the "fresh start would help" notification
            with TH.lock:
                if TH.busy:
                    return self._json({"error": "wait until the run ends"}, 409)
                if not (TH.session_id or TH.history):
                    return self._json({"error": "the next request already starts a fresh conversation"}, 409)
                TH.rotate(manual=True)
            return self._json({"ok": True})
        if u == "/api/new_thread":
            if TH.busy:
                return self._json({"error": "stop the run first"}, 409)
            TH.forget()
            BUS.reset()
            BUS.emit("project", path=TH.project, git=is_git(TH.project) if TH.project else False)
            BRAIN.project = None  # re-snapshot
            return self._json({"ok": True})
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
        if u == "/api/savings":
            name, group = body.get("name"), saver_group()
            if name not in cb.SAVERS[group] or not isinstance(body.get("on"), bool) or body.get("group", group) != group:
                return self._json({"error": "this setting does not belong to the planner in use"}, 400)
            CFG["savers"][group][name] = body["on"]
            save_config()
            return self._json({"ok": True, "settings": CFG["savers"][group]})
        if u == "/api/keys":
            return self.save_keys(body)
        if u == "/api/backup":
            return self.save_backup(body)
        if u == "/api/planner":
            return self.save_planner(body)
        if u == "/api/local":
            return self.save_local(body)
        if u == "/api/local/test":
            c = ll.normalize({**CFG["local"], **self.local_draft(body)})
            if c["mode"] == "cloud":
                return self.test_cloud_coder(c, body)
            api = ll.api_url(c)
            have = ll.list_models(api)
            if not have:
                return self._json({"error": f"nothing answers at {api}" + (" (closing Settings starts llama-server)" if c["mode"] == "llama" else "")}, 400)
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
                reply = zen_probe(model) if pl.get("kind") == "opencode" else cp.tool_chat(base, key, model, timeout=45)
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
        for k in ("kind", "preset", "name", "color", "base_url", "model", "key_env", "planet"):
            if isinstance(body.get(k), str):
                pl[k] = body[k].strip()
        if pl.get("planet") and pl["planet"] not in PLANET_CHOICES:
            pl.pop("planet")
        for k in ("price_in", "price_out", "temperature"):
            if k in body:
                try:
                    pl[k] = None if body[k] in (None, "") else float(body[k])
                except (TypeError, ValueError):
                    pass
        if pl.get("kind") not in ("claude", "cloud", "opencode"):
            pl["kind"] = "claude"
        if pl["kind"] == "opencode":   # OpenCode planner: OpenCode Zen's free models, no key
            pl["preset"], pl["base_url"], pl["key_env"] = "zen", cp.PRESETS["zen"]["base_url"], ""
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

    LOCAL_KEYS = ("mode", "name", "color", "api", "model", "llama_server", "gguf", "preset", "planet")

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
        if d.get("planet") and d["planet"] not in PLANET_CHOICES:
            d.pop("planet")
        if "name" in d:
            d["name"] = d["name"][:24] or "Local"
        return d

    def save_local(self, body: dict):
        if not all(each_tab(self.stop_run)):
            return self._json({"error": "the running request did not stop; try again"}, 409)
        old = dict(CFG["local"])
        new = ll.normalize({**old, **self.local_draft(body)})
        if new["mode"] == "llama" and not new.get("gguf"):
            return self._json({"error": "pick a .gguf model file"}, 400)
        if new["mode"] == "cloud":
            if new.get("preset") not in cp.PRESETS:
                new["preset"] = "custom"
            if not (new.get("api") and new.get("model")):
                return self._json({"error": "a cloud coder needs a base URL and a model"}, 400)
            why = cp.not_free(new["preset"], ll.api_url(new), ll.model_id(new))
            if why:   # Settings offers only completely free cloud models
                return self._json({"error": why}, 400)
            clash = same_ai(CFG["planner"], new)
            if clash:
                return self._json({"error": clash}, 400)
            self.save_coder_key(new["preset"], body)
            if not coder_key(new)[0] and new["preset"] not in cp.NO_KEY:
                return self._json({"error": "add an API key for " + cp.PRESETS[new["preset"]]["label"]}, 400)
        CFG["local"] = new
        forget_backup("coder", old)
        save_config()
        restart = any(old.get(k) != new.get(k) for k in ("mode", "gguf", "llama_server", "port", "args", "context", "model"))
        if restart and LOCAL.owned():
            LOCAL.stop()   # the old server; boot starts the new one
        each_tab(lambda: BUS.emit("local", **local_info(), restarted=restart))
        tabs.spawn(BOOT.check_atomic).start()
        return self._json({"ok": True, "local": local_info()})

    def test_cloud_coder(self, c: dict, body: dict):
        """Load list: this provider's free models that take tool calls (the coder edits files through tools).
        Test: one tiny request with tools to the chosen model."""
        api = (c.get("api") or "").rstrip("/")
        key = (body.get("api_key") or "").strip() or coder_key(c)[0]
        if not api:
            return self._json({"error": "pick a provider or enter its base URL"}, 400)
        if not key and c.get("preset") not in cp.NO_KEY:
            return self._json({"error": "enter the API key for this provider"}, 400)
        try:
            prov, cat = cp.model_catalog(api, key)
        except cp.ApiError as e:
            return self._json({"error": str(e).splitlines()[0][:400]}, 400)
        except Exception as e:
            return self._json({"error": f"{type(e).__name__}: {e}"[:400]}, 400)
        for m in cat:
            m["check"] = MODEL_CHECKS.get(api, m["id"])
        usable = [m["id"] for m in cat if m.get("test") and (m.get("check") or {}).get("ok") is not False]
        models = usable or [m["id"] for m in cat]
        models = [m for m in models if not same_ai(CFG["planner"], {**c, "model": m})]   # never the planner's own AI
        if not body.get("probe"):
            return self._json({"ok": True, "models": models, "free_only": bool(usable), "provider": prov,
                               "free_note": cp.FREE_NOTE.get(prov, "")})
        model = ll.model_id(c)
        clash = same_ai(CFG["planner"], c)
        if clash:
            return self._json({"error": clash}, 400)
        t0 = time.time()
        try:
            reply = (zen_probe(model) if c.get("preset") == "zen"   # Zen's free models answer only through OpenCode
                     else cp.tool_chat(api, key, model, timeout=45))
        except cp.ApiError as e:
            return self._json({"error": str(e).splitlines()[0][:400]}, 400)
        except Exception as e:
            return self._json({"error": f"{type(e).__name__}: {e}"[:400]}, 400)
        MODEL_CHECKS.put(api, model, {"ok": True, "ms": int((time.time() - t0) * 1000), "reply": reply[:80]})
        return self._json({"ok": True, "reply": reply[:200], "models": models, "ms": int((time.time() - t0) * 1000)})

    @staticmethod
    def save_coder_key(preset: str, body: dict) -> None:
        """The coder's key: shared with the planner per provider, except Custom (its own slot)."""
        key = (body.get("api_key") or "").strip()
        if not key and not body.get("clear_key"):
            return
        if preset == "custom":
            sec = load_secrets()
            ck = sec.setdefault("coder_keys", {})
            if key:
                ck["custom"] = key
            else:
                ck.pop("custom", None)
            STATE_DIR.mkdir(exist_ok=True)
            SECRETS_PATH.write_text(json.dumps(sec, indent=2), encoding="utf-8")
        else:
            save_secret(preset, key or None)

    def save_keys(self, body: dict):
        """Keys typed in the dialog the app shows when it opens: each is checked with the provider first."""
        keys = body.get("keys") if isinstance(body.get("keys"), dict) else {}
        bad = {}
        for preset, key in keys.items():
            key = (key or "").strip() if isinstance(key, str) else ""
            if not key or preset not in cp.FREE_MODELS:
                continue
            try:
                cp.list_models(cp.PRESETS[preset]["base_url"], key, timeout=15)
            except cp.ApiError as e:
                msg = str(e).splitlines()[0][:240]
                if re.match(r"HTTP (400|401|403)\b", msg):
                    bad[preset] = msg
                    continue
            save_secret(preset, key)
        if bad:
            return self._json({"error": "; ".join(f"{cp.PRESETS[k]['label']}: {v}" for k, v in bad.items()),
                               "bad": bad, "keys": keys_needed()}, 400)
        CFG["keys_confirmed"] = True
        save_config()
        tabs.spawn(BOOT.check_planner).start()
        tabs.spawn(BOOT.check_atomic).start()
        return self._json({"ok": True, "keys": keys_needed()})

    def save_backup(self, body: dict):
        """Settings > Backups and the buttons of the credits popup."""
        role, act = body.get("role"), body.get("action")
        if isinstance(body.get("auto"), bool):
            set_backup(auto=body["auto"])
        if role in ("planner", "coder"):
            known = {c["id"] for c in fb.candidates(role)}
            for k in ("order", "off"):
                if isinstance(body.get(k), list):
                    set_backup(**{k: {**(backup_cfg()[k] or {}), role: [x for x in body[k] if x in known]}})
        if act == "clear":           # try every model again, whatever it said before
            LIMITS.clear()
        if act == "switch":
            if role not in ("planner", "coder"):
                return self._json({"error": "planner or coder?"}, 400)
            cand = next_backup(role)
            if not cand:
                return self._json({"error": "no backup model is available right now. " + next_free(role)}, 409)
            with TH.lock:
                if TH.busy:
                    if role == "coder":
                        return self._json({"error": "a run is going: the coder can be switched when it ends"}, 409)
                    TH.switch_req = cand       # taken by the next planner step
                    return self._json({"ok": True, "queued": True, "to": cand["label"]})
                resume = TH.pending if body.get("resume") else ""
                TH.busy = bool(resume)
            old, q = role_label(role), LIMITS.quota(role_id(role).split("/", 1)[0])
            out = LIMITS.blocked(role_id(role))
            switch_role(role, cand, "you switched it", out["until"] if out else q["resets"] if q else 0, pending=resume)
            if resume:
                TH.pending = ""
                text = (takeover_text(old, "it could not go on") if role == "planner" else "") + resume
                tabs.spawn(run_message, text, "orchestrator").start()
            return self._json({"ok": True, "to": cand["label"], "resumed": bool(resume)})
        return self._json({"ok": True, **backup_info()})

    def save_planner(self, body: dict):
        if not all(each_tab(self.stop_run)):
            return self._json({"error": "the running request did not stop; try again"}, 409)
        old = dict(CFG["planner"])
        pl = self.draft(body)
        if pl["kind"] == "cloud" and not (planner_base(pl) and pl.get("model")):
            return self._json({"error": "a cloud planner needs a base URL and a model"}, 400)
        why = cp.not_free(pl["preset"], planner_base(pl), pl.get("model") or "", "planner") if pl["kind"] == "cloud" else ""
        if pl["kind"] == "opencode" and (pl.get("model") or "") not in [m["id"] for m in cp.FREE_MODELS["zen"]]:
            why = f"{pl.get('model') or '(no model)'} is not one of OpenCode Zen's free models: pick " + \
                  ", ".join(m["id"] for m in cp.FREE_MODELS["zen"])
        if why:   # Settings offers only completely free cloud models
            return self._json({"error": why}, 400)
        clash = same_ai(pl, CFG["local"])
        if clash:
            return self._json({"error": clash.replace("pick a different model or provider",
                                                      "pick a different planner, or change the coder in Settings > Local coder")}, 400)
        if body.get("clear_key"):
            save_secret(pl["preset"], None)
        elif (body.get("api_key") or "").strip():
            save_secret(pl["preset"], body["api_key"].strip())
        old_cm = CFG.get("claude_model") or ""
        if isinstance(body.get("claude_model"), str):
            CFG["claude_model"] = body["claude_model"].strip()
        CFG["planner"] = pl
        forget_backup("planner", old)
        save_config()
        changed = any(old.get(k) != pl.get(k) for k in ("kind", "preset", "base_url", "model")) \
            or (pl["kind"] == "claude" and old_cm != CFG.get("claude_model"))
        def apply():
            if changed:  # a different brain cannot continue the old conversation
                TH.forget()
                BUS.reset()
                BUS.emit("project", path=TH.project, git=is_git(TH.project) if TH.project else False)
                BRAIN.project = None
            BUS.emit("planner", **planner_info(), switched=changed)
        each_tab(apply)
        tabs.spawn(BOOT.check_planner).start()
        return self._json({"ok": True, "planner": planner_info(), "new_thread": changed})

    def test_planner(self, body: dict):
        pl = self.draft(body)
        if pl["kind"] == "opencode":   # Zen's free models answer only through OpenCode
            t0 = time.time()
            try:
                reply = zen_probe(pl.get("model") or "")
            except cp.ApiError as e:
                return self._json({"error": str(e)}, 400)
            return self._json({"ok": True, "reply": reply, "ms": int((time.time() - t0) * 1000)})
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


BRAIN = tabs.Proxy("brain")
LOCAL = ll.LocalModel(STATE_DIR)
atexit.register(LOCAL.stop)
OCSERVE = tabs.Proxy("ocserve")


def stop_servers() -> None:
    for t in list(tabs.TABS.values()):
        t.ocserve.stop()


atexit.register(stop_servers)
for row in tabs.load_list(STATE_DIR):
    open_tab(row["id"], row["project"])
OUTSIDE = outside.OutsideWatcher(
    lambda ev_type, /, **d: each_tab(lambda: BUS.emit(ev_type, persist=False, **d)),
    is_app_session=lambda sid: sid in APP_SESSIONS,
    app_offload_project=lambda: [t.th.offload_project for t in list(tabs.TABS.values())],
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
    for t in list(tabs.TABS.values()):
        start_tab(t)
    OUTSIDE.start()
    tabs.spawn(UP.prune).start()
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
        stop_servers()


if __name__ == "__main__":
    main()
