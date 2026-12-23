"""Live view of the local coder while offload.ps1 runs.

Three sources, all read-only:
- OcServe: the app keeps one `opencode serve` running; offload.ps1 attaches to it (`-Attach`), so the
  agent's thinking and replies stream here token by token through `/global/event`.
- LiveTap: follows that event stream and turns it into `local_live` events (think / say deltas, tool calls
  as they start).
- Meter: polls llama-server (`/slots`, and its log when the app started it) for "reading the prompt 40%" /
  "writing, 320 tokens, 18 tok/s", and warns when the GPU is out of memory and the model has slowed to a crawl.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

import background
import fallback

NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.5):
            return True
    except OSError:
        return False


class OcServe:
    """One long-lived `opencode serve` on 127.0.0.1, restarted when the local coder's config file changes."""

    def __init__(self, state_dir: Path):
        self.log_path = Path(state_dir) / "opencode-serve.log"
        self.proc: subprocess.Popen | None = None
        self.port = 0
        self.key = ""
        self.lock = threading.Lock()

    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}" if self.port else ""

    def alive(self) -> bool:
        return bool(self.proc and self.proc.poll() is None and port_open(self.port))

    def ensure(self, opencode: str, config_path: Path, env: dict, wait_s: float = 25,
               quiet: bool = True) -> tuple[str, str]:
        """Returns (url, error). url is '' when it could not start (offload.ps1 then runs without it)."""
        try:
            raw = Path(config_path).read_bytes()
            h = hashlib.sha1(raw)
            for plug in json.loads(raw).get("plugin") or []:   # a changed plugin file needs a restart too
                try:
                    h.update(Path(plug).read_bytes())
                except (OSError, TypeError):
                    pass
            h.update(b"quiet" if quiet else b"")
            key = h.hexdigest()
        except (OSError, ValueError, AttributeError):
            key = ""
        with self.lock:
            if self.alive() and key == self.key:
                return self.url(), ""
            self._stop()
            port = free_port()
            env = dict(env, OPENCODE_CONFIG=str(config_path))
            self.log_path.parent.mkdir(exist_ok=True)
            log = open(self.log_path, "w", encoding="utf-8", errors="replace")
            try:
                p = background.popen([opencode, "serve", "--port", str(port), "--hostname", "127.0.0.1"], quiet=quiet,
                                     stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                                     env=env, creationflags=NO_WINDOW)
            except OSError as e:
                return "", f"could not start opencode serve: {e}"
            self.proc, self.port, self.key = p, port, key
        t0 = time.time()
        while time.time() - t0 < wait_s:
            if p.poll() is not None:
                return "", "opencode serve exited: " + self._tail()
            if port_open(port):
                return self.url(), ""
            time.sleep(0.25)
        return "", "opencode serve did not start in time"

    def _tail(self) -> str:
        try:
            return " | ".join(self.log_path.read_text(encoding="utf-8", errors="replace").strip().splitlines()[-3:])
        except OSError:
            return ""

    def _stop(self) -> None:
        p, self.proc, self.port = self.proc, None, 0
        if p and p.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(p.pid), "/T", "/F"], capture_output=True, creationflags=NO_WINDOW)
            else:
                p.kill()

    def stop(self) -> None:
        with self.lock:
            self._stop()


def _same_dir(a: str, b: str) -> bool:
    n = lambda p: os.path.normcase(os.path.normpath(p or ""))
    return bool(a) and n(a) == n(b)


def _target(tool: str, inp: dict, project: str) -> str:
    inp = inp or {}
    for k in ("filePath", "path"):
        if inp.get(k):
            p = str(inp[k])
            try:
                p = os.path.relpath(p, project) if os.path.isabs(p) else p
            except ValueError:
                pass
            return p.replace("\\", "/")
    if inp.get("command"):
        return str(inp["command"])[:300]
    if inp.get("pattern"):
        return f'"{inp["pattern"]}"'
    return ""


LOOP_SPAN = 1500       # chars of exact repetition at the end of a part that count as a degenerate loop
LOOP_MAX_PERIOD = 300  # longest repeating unit looked for (e.g. "1254: \n" is 7)


def loop_period(text: str, span: int = LOOP_SPAN, max_period: int = LOOP_MAX_PERIOD) -> int:
    """Length of the unit the last `span` chars of text repeat exactly (0 if they do not).
    Small models sometimes fall into emitting the same line forever ("1254: \\n1254: \\n..."), most often
    while writing a compaction summary; no real reasoning or answer repeats one unit for 1500 chars."""
    if len(text) < span + max_period:
        return 0
    tail = text[-(span + max_period):]
    for p in range(1, max_period + 1):
        unit = tail[-p:]
        if not unit.strip():
            continue   # runs of spaces / blank lines are padding, not a loop
        if tail[-span:] == tail[-span - p:-p]:
            return p
    return 0


LIMIT_RE = re.compile(r"free usage (?:limit reached|exceeded)|FreeUsageLimitError|GoUsageLimitError", re.I)
MAX_RETRIES = 6      # retries in a row without any output before a coder is given up (only when a backup is ready)
LONG_WAIT_S = 600   # opencode sleeping longer than this before its next try means a quota, not a busy moment


def quota_wait(status: dict) -> dict | None:
    """opencode answers a used-up free quota by sleeping until it resets (over an hour) and trying again, without
    printing anything: the run looks stuck. For such a retry status returns {message, next (epoch s, 0 if unknown)};
    None for an ordinary short retry."""
    msg = str(status.get("message") or "")
    try:
        nxt = float(status.get("next") or 0) / 1000
    except (TypeError, ValueError):
        nxt = 0.0
    reason = str((status.get("action") or {}).get("reason") or "")
    if reason in ("free_tier_limit", "account_rate_limit") or LIMIT_RE.search(msg) or nxt - time.time() > LONG_WAIT_S:
        return {"message": msg, "next": nxt}
    return None


class LiveTap:
    """Follows opencode's /global/event stream for one project and emits `local_live` events.
    Also a loop guard: when the coder's text or thinking repeats one unit over and over, the session is
    aborted (offload.ps1 then runs the check and, if it fails, a repair attempt in a fresh session)."""

    def __init__(self, url: str, project: str, emit):
        self.url, self.project, self.emit = url, project, emit
        self.stop_ev = threading.Event()
        self.tails: dict[str, str] = {}      # partID -> end of its streamed text (loop guard)
        self.unchecked: dict[str, int] = {}  # partID -> chars streamed since the last loop check
        self.loops = 0                       # degenerate loops stopped in this run
        self.limit: dict | None = None       # set once the provider's quota is used up (see quota_wait)
        self.on_limit = None                 # called once, with that dict
        self.give_up = False                 # also stop after MAX_RETRIES failed tries in a row
        self.retries = 0
        self.kinds: dict[str, str] = {}      # partID -> think | say
        self.seen: set = set()               # tool calls already announced
        self.sessions: set[str] = set()      # opencode sessions of this run (to abort on Stop)
        self.buf: dict[str, str] = {}
        self.last_flush = 0.0
        self.resp = None
        threading.Thread(target=self.run, daemon=True).start()

    def stop(self) -> None:
        self.stop_ev.set()
        self.flush(force=True)
        try:
            if self.resp:
                self.resp.close()
        except Exception:
            pass

    def abort(self) -> None:
        from urllib.parse import quote
        for sid in list(self.sessions):
            try:
                req = urllib.request.Request(f"{self.url}/session/{sid}/abort?directory={quote(self.project)}",
                                             data=b"{}", method="POST", headers={"Content-Type": "application/json"})
                urllib.request.urlopen(req, timeout=5).close()
            except Exception:
                pass

    def flush(self, force: bool = False) -> None:
        if not self.buf or (not force and time.time() - self.last_flush < 0.2):
            return
        buf, self.buf = self.buf, {}
        self.last_flush = time.time()
        for kind, text in buf.items():
            if text:
                self.emit("local_live", persist=False, kind=kind, delta=text)

    def watch_loop(self, pid: str, kind: str, delta: str) -> None:
        if pid not in self.tails and len(self.tails) > 64:
            self.tails.clear()
            self.unchecked.clear()
        tail = (self.tails.get(pid, "") + delta)[-(LOOP_SPAN + LOOP_MAX_PERIOD + 200):]
        self.tails[pid] = tail
        self.unchecked[pid] = self.unchecked.get(pid, 0) + len(delta)
        if self.unchecked[pid] < 200:
            return
        self.unchecked[pid] = 0
        period = loop_period(tail)
        if not period:
            return
        self.tails[pid] = ""
        self.unchecked[pid] = -10 ** 9   # never again for this part
        self.loops += 1
        self.flush(force=True)
        unit = tail[-period:]
        if "\n" in unit:   # show the repeated line from its start: "1254:" rather than "254:  1"
            i = unit.index("\n") + 1
            unit = unit[i:] + unit[:i]
        unit = " ".join(unit.split())[:60]
        where = "thinking" if kind == "think" else "reply"
        self.emit("notice", text=f"The coder got stuck in a loop, writing \"{unit}\" over and over in its {where} "
                  "(often while summarising a full context). Stopped that turn; the check decides what runs next "
                  "(a failed check starts a repair attempt in a fresh session).")
        self.emit("offload_line", kind="fail", text=f"! loop guard: repeated \"{unit}\" for {LOOP_SPAN}+ chars, turn aborted")
        threading.Thread(target=self.abort, daemon=True).start()

    def run(self) -> None:
        while not self.stop_ev.is_set():
            try:
                req = urllib.request.Request(self.url + "/global/event", headers={"Accept": "text/event-stream"})
                self.resp = urllib.request.urlopen(req, timeout=60)
                for raw in self.resp:
                    if self.stop_ev.is_set():
                        return
                    line = raw.decode("utf-8", "replace").strip()
                    if line.startswith("data:"):
                        try:
                            self.handle(json.loads(line[5:]))
                        except (ValueError, KeyError, TypeError):
                            pass
                    self.flush()
            except Exception:
                if self.stop_ev.wait(1.0):
                    return

    def handle(self, ev: dict) -> None:
        if not _same_dir(ev.get("directory", ""), self.project):
            return
        pl = ev.get("payload") or ev
        t, p = pl.get("type", ""), pl.get("properties") or {}
        if p.get("sessionID"):
            self.sessions.add(p["sessionID"])
        if t == "message.part.delta":
            kind = self.kinds.get(p.get("partID", ""))
            if kind and p.get("field") == "text" and p.get("delta"):
                self.retries = 0
                self.buf[kind] = self.buf.get(kind, "") + p["delta"]
                self.watch_loop(p.get("partID", ""), kind, p["delta"])
        elif t == "message.part.updated":
            part = p.get("part") or {}
            pt = part.get("type")
            if pt in ("reasoning", "text") and part.get("id") not in self.kinds and not part.get("text"):
                # a new (still empty) part of the assistant's answer: its deltas follow
                self.flush(force=True)
                self.kinds[part["id"]] = "think" if pt == "reasoning" else "say"
                self.emit("local_live", persist=False, kind="start_" + self.kinds[part["id"]])
            elif pt == "tool":
                st = part.get("state") or {}
                cid = part.get("callID") or part.get("id")
                if st.get("status") == "running" and cid not in self.seen:   # announced as it starts; the result comes from offload.ps1
                    self.seen.add(cid)
                    self.flush(force=True)
                    self.emit("local_live", persist=False, kind="tool", tool=part.get("tool", ""),
                              target=_target(part.get("tool", ""), st.get("input"), self.project))
            elif pt == "step-start":
                self.emit("local_live", persist=False, kind="step")
        elif t == "session.status" and (p.get("status") or {}).get("type") == "retry":
            s = p["status"]
            hit = quota_wait(s)
            self.retries += 1
            why = fallback.classify(str(s.get("message") or ""))
            if not hit and self.give_up and (why == "quota" or self.retries >= MAX_RETRIES):
                hit = {"message": str(s.get("message") or "no answer"), "next": 0.0, "kind": why if why != "other" else "busy"}
            if hit and not self.limit:
                self.limit = hit
                if self.on_limit:
                    threading.Thread(target=self.on_limit, args=(hit,), daemon=True).start()
            self.emit("local_live", persist=False, kind="retry", text=str(s.get("message") or "retrying"))


PROMPT_RE = re.compile(r"prompt processing,.*?n_tokens\s*=\s*(\d+),\s*progress\s*=\s*([\d.]+),.*?([\d.]+)\s*tokens per second")


def gpu_report() -> dict:
    """GPU memory use, and the programs using most of it (Windows). {} if unknown."""
    out: dict = {}
    try:
        r = subprocess.run(["nvidia-smi", "--query-gpu=memory.used,memory.total", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=5, creationflags=NO_WINDOW)
        used, total = [int(x) for x in r.stdout.strip().splitlines()[0].split(",")]
        out.update(used_mb=used, total_mb=total)
    except Exception:
        return out
    if os.name == "nt":
        ps = ("$c=(Get-Counter '\\GPU Process Memory(*)\\Dedicated Usage' -ErrorAction SilentlyContinue).CounterSamples;"
              "$c | ? { $_.CookedValue -gt 400MB } | % { $id=[int]($_.InstanceName -replace '^pid_(\\d+)_.*','$1');"
              "$n=(Get-Process -Id $id -ErrorAction SilentlyContinue).ProcessName; \"$n|$([int]($_.CookedValue/1MB))\" }")
        try:
            r = subprocess.run(["powershell", "-NoProfile", "-Command", ps], capture_output=True, text=True,
                               timeout=15, creationflags=NO_WINDOW)
            procs: dict[str, int] = {}
            for line in r.stdout.splitlines():
                if "|" in line:
                    n, mb = line.rsplit("|", 1)
                    if n and n.lower() != "llama-server":
                        procs[n] = procs.get(n, 0) + int(mb)
            out["top"] = sorted(procs.items(), key=lambda x: -x[1])[:4]
        except Exception:
            pass
    return out


class Meter:
    """Polls the local model server while a run is going: prompt progress, tokens written, speed."""

    def __init__(self, api_url: str, log_path: Path | None, emit):
        self.base = re.sub(r"/v1/?$", "", api_url.rstrip("/"))
        self.log_path, self.emit = log_path, emit
        self.stop_ev = threading.Event()
        self.log_off = log_path.stat().st_size if log_path and log_path.exists() else 0
        threading.Thread(target=self.run, daemon=True).start()

    def stop(self) -> None:
        self.stop_ev.set()

    def slot(self) -> dict | None:
        try:
            with urllib.request.urlopen(self.base + "/slots", timeout=2) as r:
                d = json.load(r)
            return d[0] if isinstance(d, list) and d else None
        except Exception:
            return None

    def new_log_lines(self) -> list[str]:
        if not self.log_path:
            return []
        try:
            size = self.log_path.stat().st_size
            if size < self.log_off:
                self.log_off = 0
            with open(self.log_path, "rb") as fh:
                fh.seek(self.log_off)
                data = fh.read(size - self.log_off)
            self.log_off = size
            return data.decode("utf-8", "replace").splitlines()
        except OSError:
            return []

    def run(self) -> None:
        slots_ok = True
        last_dec, last_t, busy_since, slow_since, warned = None, time.time(), None, None, 0.0
        stage, pct, ptps = "", None, None
        while not self.stop_ev.wait(1.5):
            for line in self.new_log_lines():
                m = PROMPT_RE.search(line)
                if m:
                    stage, pct, ptps = "prompt", float(m.group(2)), float(m.group(3))
            s = self.slot() if slots_ok else None
            if s is None and slots_ok and stage == "":
                slots_ok = self.slot() is not None   # not llama-server: only the log (if any) is used
            now = time.time()
            info: dict = {}
            if s is not None:
                nt = (s.get("next_token") or [{}])[0]
                dec = int(nt.get("n_decoded") or 0)
                processing = bool(s.get("is_processing"))
                if not processing:
                    stage, pct, ptps, last_dec, busy_since = "idle", None, None, None, None
                    info = {"stage": "idle"}
                else:
                    busy_since = busy_since or now
                    if dec > 0:
                        tps = None if last_dec is None or dec < last_dec else (dec - last_dec) / max(.1, now - last_t)
                        stage = "gen"
                        info = {"stage": "gen", "tokens": dec, "tps": round(tps, 1) if tps is not None else None}
                    else:
                        info = {"stage": "prompt", "pct": pct, "tps": ptps, "secs": int(now - busy_since)}
                    last_dec, last_t = dec, now
            elif stage == "prompt":
                info = {"stage": "prompt", "pct": pct, "tps": ptps}
            if not info:
                continue
            slow = (info["stage"] == "prompt" and ((info.get("tps") is not None and info["tps"] < 25) or info.get("secs", 0) > 90)) \
                or (info["stage"] == "gen" and info.get("tps") is not None and info["tps"] < 3)
            slow_since = (slow_since or now) if slow else None
            if slow_since and now - slow_since > 15 and now - warned > 120:
                warned = now
                g = gpu_report()
                info["slow"] = True
                if g.get("total_mb"):
                    info["gpu"] = g
            self.emit("local_meter", persist=False, **info)
