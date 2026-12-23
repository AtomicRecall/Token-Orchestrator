"""The local coder model: where it runs and how OpenCode reaches it.

Three ways to run it (config.json "local".mode, or Settings > Local coder):
  llama   Token Orchestrator starts llama-server itself with a .gguf file. Atomic Chat is not needed.
          If something already serves a model on that port (Atomic Chat, an earlier run), that is used.
  atomic  the Atomic Chat app serves the model (it is started if its API is down).
  server  any OpenAI-compatible server you run yourself (Ollama, LM Studio, vLLM, another llama-server).

OpenCode (the coding agent offload.ps1 drives) gets a small config file with one provider,
"tolocal", pointing at that server (env OPENCODE_CONFIG; it is merged with your own opencode config).
"""
from __future__ import annotations

import glob
import json
import os
import socket
import subprocess
import threading
import time
import urllib.request
from pathlib import Path
from urllib.parse import urlparse

NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
APPDATA = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
ATOMIC_DATA = APPDATA / "Atomic Chat" / "data"

# llama-server flags: the ones Atomic Chat uses for Inkling, minus the picture projector (coding never needs it),
# and leaving 2 GB of GPU memory free: with 0 (Atomic Chat's value) a browser or the app's own window growing later
# pushes the model out of GPU memory and it slows to a crawl.
DEFAULT_ARGS = ["--jinja", "-ngl", "-1", "--flash-attn", "auto", "--cont-batching", "--parallel", "1", "-kvu",
                "--no-reasoning-preserve", "--n-predict", "16384", "--reasoning-budget", "8192",
                "--fit", "on", "--fit-ctx", "131072", "--fit-target", "2048"]
OLD_DEFAULT_ARGS = [DEFAULT_ARGS[:-1] + ["0"]]

DEFAULT = {"mode": "llama", "name": "Inkling", "color": "#2ff3e0",
           "api": "http://127.0.0.1:1337/v1", "model": "AtomicChat/Inkling-2-Mini-Uncensored-AD-IQ4_XS",
           "llama_server": "", "gguf": "", "port": 1337, "context": 131072, "args": DEFAULT_ARGS,
           "wait_s": 240}


def find_llama_servers() -> list[str]:
    """llama-server.exe builds on this machine: Atomic Chat's (newest first, CUDA before CPU), then PATH."""
    found = sorted(glob.glob(str(ATOMIC_DATA / "llamacpp-upstream" / "backends" / "*" / "*" / "build" / "bin" / "llama-server.exe")),
                   key=lambda p: (Path(p).parts[-5], "cuda" in p.lower()), reverse=True)
    for name in ("llama-server.exe", "llama-server"):
        for d in os.environ.get("PATH", "").split(os.pathsep):
            p = Path(d) / name
            if d and p.is_file():
                found.append(str(p))
    return list(dict.fromkeys(found))


def find_models() -> list[dict]:
    """.gguf models Atomic Chat downloaded: [{id, path}] (the id is what Atomic Chat calls it)."""
    out = []
    for p in sorted(glob.glob(str(ATOMIC_DATA / "llamacpp" / "models" / "*" / "*" / "model.gguf"))):
        parts = Path(p).parts
        out.append({"id": f"{parts[-3]}/{parts[-2]}", "path": p})
    return out


CODER_KEY_ENV = "TOKEN_ORCH_CODER_KEY"   # a cloud coder's API key reaches opencode through this env var
EDIT_GUARD = Path(__file__).resolve().parent / "opencode_plugins" / "edit_guard.js"   # opencode plugin for the coder


def normalize(cfg: dict | None, legacy: dict | None = None) -> dict:
    """Fill the local section with defaults; the first time, carry over the old atomic_* settings."""
    legacy = legacy or {}
    c = {**DEFAULT, **(cfg or {})}
    if not cfg:  # first run of this version
        c["api"] = legacy.get("atomic_api") or c["api"]
        c["model"] = legacy.get("local_model") or c["model"]
    if not c.get("llama_server"):
        s = find_llama_servers()
        c["llama_server"] = s[0] if s else ""
    if not c.get("gguf"):
        ms = find_models()
        hit = next((m for m in ms if m["id"] == c.get("model")), ms[0] if ms else None)
        c["gguf"] = hit["path"] if hit else ""
    if c["mode"] not in ("llama", "atomic", "server", "cloud"):
        c["mode"] = "llama"
    if c.get("args") in OLD_DEFAULT_ARGS:   # an earlier default, never edited by the user
        c["args"] = list(DEFAULT_ARGS)
    return c


def api_url(c: dict) -> str:
    if c["mode"] == "llama":
        return f"http://127.0.0.1:{int(c.get('port') or 1337)}/v1"
    return (c.get("api") or DEFAULT["api"]).rstrip("/")


def model_id(c: dict) -> str:
    if c.get("model"):
        return c["model"]
    if c["mode"] == "llama" and c.get("gguf"):
        p = Path(c["gguf"])
        return p.parent.name if p.name == "model.gguf" else p.stem
    return "local-model"


def list_models(api: str, timeout: float = 2.5) -> list[str]:
    try:
        with urllib.request.urlopen(api.rstrip("/") + "/models", timeout=timeout) as r:
            return [m.get("id", "") for m in json.loads(r.read()).get("data") or []]
    except Exception:
        return []


def port_busy(port: int) -> bool:
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.4).close()
        return True
    except OSError:
        return False


def chat(api: str, model: str, prompt: str, timeout: float = 120) -> str:
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": 400}).encode()
    req = urllib.request.Request(api.rstrip("/") + "/chat/completions", data=body,
                                 headers={"Content-Type": "application/json", "Authorization": "Bearer local"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        msg = (json.loads(r.read()).get("choices") or [{}])[0].get("message") or {}
    return (msg.get("content") or msg.get("reasoning_content") or "").strip()


class LocalModel:
    """Owns the llama-server process when the app runs the model itself."""

    def __init__(self, state_dir: Path) -> None:
        self.state_dir = state_dir
        self.proc: subprocess.Popen | None = None
        self.lock = threading.Lock()
        self.log_path = state_dir / "llama-server.log"
        self.started_cfg: dict | None = None

    # ---------------------------------------------------------------- status
    def owned(self) -> bool:
        return self.proc is not None and self.proc.poll() is None

    def describe(self, c: dict) -> str:
        return {"llama": "llama-server (run by this app)", "atomic": "Atomic Chat",
                "server": "your local server", "cloud": "a cloud AI"}[c["mode"]]

    # ---------------------------------------------------------------- start / stop
    def stop(self) -> None:
        with self.lock:
            p, self.proc = self.proc, None
        if p and p.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True, creationflags=NO_WINDOW)
            else:
                p.kill()

    def start_llama(self, c: dict) -> str:
        """Start llama-server; returns '' or an error message."""
        exe, gguf = c.get("llama_server") or "", c.get("gguf") or ""
        if not exe or not Path(exe).is_file():
            return "llama-server.exe not found: set its path in Settings > Local coder"
        if not gguf or not Path(gguf).is_file():
            return "no .gguf model file: set it in Settings > Local coder"
        port = int(c.get("port") or 1337)
        args = [a for a in (c.get("args") or DEFAULT_ARGS) if isinstance(a, str)]
        if c.get("context"):   # the Context setting wins over the flags, so llama-server and OpenCode agree
            ctx = str(int(c["context"]))
            if "--fit-ctx" in args and args.index("--fit-ctx") + 1 < len(args):
                args[args.index("--fit-ctx") + 1] = ctx
            if "-c" not in args and "--ctx-size" not in args:
                args += ["-c", ctx]
        cmd = [exe, "--no-webui", "-m", gguf, "-a", model_id(c), "--host", "127.0.0.1", "--port", str(port), *args]
        self.state_dir.mkdir(exist_ok=True)
        log = open(self.log_path, "w", encoding="utf-8", errors="replace")
        log.write("$ " + subprocess.list2cmdline(cmd) + "\n\n")
        log.flush()
        try:
            p = subprocess.Popen(cmd, cwd=str(Path(exe).parent), stdout=log, stderr=subprocess.STDOUT,
                                 stdin=subprocess.DEVNULL, creationflags=NO_WINDOW)
        except OSError as e:
            return f"could not start llama-server: {e}"
        with self.lock:
            self.proc, self.started_cfg = p, dict(c)
        return ""

    def log_tail(self, n: int = 6) -> str:
        try:
            lines = [l for l in self.log_path.read_text(encoding="utf-8", errors="replace").splitlines() if l.strip()]
        except OSError:
            return ""
        return " | ".join(lines[-n:])[-600:]

    def ensure(self, c: dict, status, atomic_exe: str = "", stop_flag=lambda: False) -> tuple[bool, str]:
        """Make sure the configured server answers with a model. status(text) reports progress.
        Returns (ok, detail)."""
        api = api_url(c)
        models = list_models(api)
        if models:
            if c["mode"] == "llama" and not self.owned():
                return True, f"{model_id(c).split('/')[-1]} · already served on port {c.get('port')} (not started by this app)"
            return True, f"{model_id(c).split('/')[-1]} · {self.describe(c)}"
        if c["mode"] == "server":
            return False, f"nothing answers at {api}: start your local model server (Ollama, LM Studio, …) or change it in Settings"
        if c["mode"] == "atomic":
            if os.name == "nt" and atomic_exe:
                r = subprocess.run(["tasklist", "/FI", "IMAGENAME eq " + Path(atomic_exe).name, "/NH"],
                                   capture_output=True, text=True, creationflags=NO_WINDOW)
                if Path(atomic_exe).name.lower() not in r.stdout.lower():
                    if not Path(atomic_exe).exists():
                        return False, f"Atomic Chat not found at {atomic_exe}"
                    status("starting Atomic Chat…")
                    flags = (subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name == "nt" else 0
                    try:
                        subprocess.Popen([atomic_exe], cwd=str(Path(atomic_exe).parent), creationflags=flags, close_fds=True,
                                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    except OSError as e:
                        return False, f"could not start Atomic Chat: {e}"
        else:  # llama
            port = int(c.get("port") or 1337)
            if not self.owned():
                if port_busy(port):
                    return False, (f"port {port} is taken by another program that serves no model (Atomic Chat with no "
                                   "model loaded?): close it, or pick another port in Settings > Local coder")
                err = self.start_llama(c)
                if err:
                    return False, err
        t0 = time.time()
        while time.time() - t0 < float(c.get("wait_s") or 240):
            if stop_flag():
                return False, "cancelled"
            if c["mode"] == "llama" and self.proc is not None and self.proc.poll() is not None:
                return False, f"llama-server exited ({self.proc.returncode}): {self.log_tail()}"
            what = "loading the model into the GPU" if c["mode"] == "llama" else "waiting for Atomic Chat's API and model"
            status(f"{what}… {int(time.time() - t0)}s")
            if list_models(api):
                return True, f"{model_id(c).split('/')[-1]} · {self.describe(c)} · ready in {int(time.time() - t0)}s"
            time.sleep(1.5)
        if c["mode"] == "atomic":
            return False, "Atomic Chat is open but its API has no model: load the model and turn on the Local API Server"
        return False, f"llama-server did not answer in time: {self.log_tail()}"

    # ---------------------------------------------------------------- opencode
    def opencode_config(self, c: dict, key_tag: str = "", instructions: list[str] | None = None,
                        dest: Path | None = None) -> tuple[Path, str]:
        """Write dest (default state/opencode.json) (provider 'tolocal') and return (path, model for opencode -m).
        A cloud coder's key is never written here: opencode reads it from the env var CODER_KEY_ENV.
        key_tag (a short hash of the key) changes the file when the key changes, so `opencode serve` restarts."""
        mid = model_id(c)
        cloud = c.get("mode") == "cloud"
        zen = cloud and c.get("preset") == "zen"   # OpenCode Zen: opencode's own provider, no endpoint or key to set
        conf = {"$schema": "https://opencode.ai/config.json",
                "provider": {} if zen else {"tolocal": {
                    "npm": "@ai-sdk/openai-compatible",
                    "name": f"{c.get('name') or 'Local'} (Token Orchestrator{' · ' + key_tag if cloud and key_tag else ''})",
                    "options": {"baseURL": api_url(c), "apiKey": "{env:%s}" % CODER_KEY_ENV if cloud else "not-needed"},
                    "models": {mid: {"name": c.get("name") or mid, "tool_call": True,
                                     "limit": {"context": int(c.get("context") or 131072), "output": 16384}}}}},
                # drop old tool outputs (whole-file reads) before the context fills: fewer compactions, and
                # small coders tend to fall into repetition loops while writing a compaction summary
                "compaction": {"auto": True, "prune": True},
                # clearer errors for the edit failures coders loop on (whitespace-stripping APIs, resent edits)
                "plugin": [str(EDIT_GUARD)] if EDIT_GUARD.exists() else []}
        if instructions:   # extra files the coder reads first (a coder that takes over a half-done plan)
            conf["instructions"] = [str(p).replace("\\", "/") for p in instructions]
        self.state_dir.mkdir(exist_ok=True)
        path = dest or self.state_dir / "opencode.json"
        txt = json.dumps(conf, indent=2)
        if not path.exists() or path.read_text(encoding="utf-8") != txt:
            path.write_text(txt, encoding="utf-8")
        return path, f"opencode/{mid}" if zen else f"tolocal/{mid}"


def host_port(api: str) -> tuple[str, int]:
    u = urlparse(api)
    return u.hostname or "127.0.0.1", u.port or (443 if u.scheme == "https" else 80)
