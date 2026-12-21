"""Cloud planner: any OpenAI-compatible chat API (OpenAI, Gemini, OpenRouter, xAI, DeepSeek,
Mistral, Groq, or a custom endpoint) as the planner, instead of the Claude Code CLI.

This module has no app state. It provides:
  PRESETS          provider defaults (base URL, key env var, display name, colour)
  ProjectTools     the tools the model gets, all confined to the project folder
  stream_chat()    a streaming /chat/completions call that yields parsed chunks
  simple_chat()    a one-shot call, used by "Test connection"
  list_models()    GET /models, used for model suggestions and the boot check
Standard library only.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import shlex
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

# Model names change often: these are only starting points, the user picks the model in Settings.
PRESETS = {
    "openai":     {"label": "OpenAI",          "name": "GPT",        "color": "#f5c84c", "base_url": "https://api.openai.com/v1",
                   "key_env": "OPENAI_API_KEY",     "model": "gpt-4.1"},
    "gemini":     {"label": "Google Gemini",   "name": "Gemini",     "color": "#4fa3ff", "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
                   "key_env": "GEMINI_API_KEY",     "model": "gemma-4-31b-it"},
    "openrouter": {"label": "OpenRouter",      "name": "OpenRouter", "color": "#c6f36b", "base_url": "https://openrouter.ai/api/v1",
                   "key_env": "OPENROUTER_API_KEY", "model": "google/gemma-4-31b-it:free"},
    "xai":        {"label": "xAI Grok",        "name": "Grok",       "color": "#e4e4e4", "base_url": "https://api.x.ai/v1",
                   "key_env": "XAI_API_KEY",        "model": "grok-4"},
    "deepseek":   {"label": "DeepSeek",        "name": "DeepSeek",   "color": "#6d8bff", "base_url": "https://api.deepseek.com/v1",
                   "key_env": "DEEPSEEK_API_KEY",   "model": "deepseek-chat"},
    "mistral":    {"label": "Mistral",         "name": "Mistral",    "color": "#ff6f61", "base_url": "https://api.mistral.ai/v1",
                   "key_env": "MISTRAL_API_KEY",    "model": "mistral-large-latest"},
    "requesty":   {"label": "Requesty",        "name": "Requesty",   "color": "#8b7bff", "base_url": "https://router.requesty.ai/v1",
                   "key_env": "REQUESTY_API_KEY",   "model": "google/gemma-4-31b-it"},
    "nvidia":     {"label": "NVIDIA (build.nvidia.com, free)", "name": "NVIDIA", "color": "#76b900",
                   "base_url": "https://integrate.api.nvidia.com/v1",
                   "key_env": "NVIDIA_API_KEY",     "model": "moonshotai/kimi-k3.1-pro"},
    "groq":       {"label": "Groq",            "name": "Groq",       "color": "#f55036", "base_url": "https://api.groq.com/openai/v1",
                   "key_env": "GROQ_API_KEY",       "model": "qwen/qwen3.8-27b"},
    "custom":     {"label": "Custom (OpenAI-compatible)", "name": "Cloud AI", "color": "#f5c84c", "base_url": "",
                   "key_env": "",                   "model": ""},
}

SKIP_DIRS = {".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache",
             "dist", "build", ".next", ".idea", ".vs", "target"}
MAX_FILE = 1_000_000
NO_WINDOW = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0


# ----------------------------------------------------------------- tools
TOOL_SPECS = [
    {"name": "list_dir", "description": "List a folder of the project (folders end with /).",
     "parameters": {"type": "object", "properties": {"path": {"type": "string", "description": "Folder relative to the project root, '.' for the root."}},
                    "required": ["path"]}},
    {"name": "find_files", "description": "Find files by glob pattern, e.g. '**/*.py' or 'services/**/build.py'.",
     "parameters": {"type": "object", "properties": {"pattern": {"type": "string"}, "path": {"type": "string", "description": "Folder to search in, default '.'."}},
                    "required": ["pattern"]}},
    {"name": "search", "description": "Search file contents with a regular expression. Returns path:line: text matches.",
     "parameters": {"type": "object", "properties": {
         "pattern": {"type": "string", "description": "Regular expression (Python syntax)."},
         "path": {"type": "string", "description": "File or folder, default '.'."},
         "glob": {"type": "string", "description": "Only files matching this glob, e.g. '*.py'."},
         "ignore_case": {"type": "boolean"}}, "required": ["pattern"]}},
    {"name": "read_file", "description": "Read a text file with line numbers. Use offset/limit for big files.",
     "parameters": {"type": "object", "properties": {
         "path": {"type": "string"}, "offset": {"type": "integer", "description": "First line, 1-based."},
         "limit": {"type": "integer", "description": "Number of lines (default 400)."}}, "required": ["path"]}},
    {"name": "write_file", "description": "Create or overwrite a file inside the project (for example PLAN.md).",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
                    "required": ["path", "content"]}},
    {"name": "edit_file", "description": "Replace one exact piece of text in a file. old_text must occur exactly once.",
     "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "old_text": {"type": "string"}, "new_text": {"type": "string"}},
                    "required": ["path", "old_text", "new_text"]}},
    {"name": "git", "description": "Run a read-only git command in the project: status, diff, log, ls-files or show.",
     "parameters": {"type": "object", "properties": {
         "command": {"type": "string", "description": "status, diff, log, ls-files or show"},
         "args": {"type": "string", "description": "Extra arguments, e.g. '--stat' or '--oneline -5'."}}, "required": ["command"]}},
]
TOOL_OP = {"read_file": "read", "write_file": "write", "edit_file": "write",
           "list_dir": "search", "find_files": "search", "search": "search"}


def openai_tools() -> list[dict]:
    return [{"type": "function", "function": t} for t in TOOL_SPECS]


class ToolError(Exception):
    pass


class ProjectTools:
    """Every path is resolved inside the project root; anything outside is refused."""

    def __init__(self, root: str) -> None:
        self.root = Path(root).resolve()

    def path(self, p: str | None, must_exist: bool = True) -> Path:
        p = (p or ".").strip().strip('"')
        cand = Path(p)
        full = (cand if cand.is_absolute() else self.root / cand).resolve()
        if full != self.root and self.root not in full.parents:
            raise ToolError(f"{p} is outside the project folder")
        if ".git" in full.relative_to(self.root).parts:
            raise ToolError("the .git folder is off limits")
        if must_exist and not full.exists():
            raise ToolError(f"{p} does not exist")
        return full

    def rel(self, full: Path) -> str:
        r = full.relative_to(self.root).as_posix()
        return r or "."

    def walk(self, base: Path):
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            for f in sorted(filenames):
                yield Path(dirpath) / f

    @staticmethod
    def text_of(p: Path) -> str | None:
        try:
            if p.stat().st_size > MAX_FILE:
                return None
            data = p.read_bytes()
        except OSError:
            return None
        if b"\0" in data[:4096]:
            return None
        return data.decode("utf-8", "replace")

    # each tool returns (result_text, [{"path", "op"}])
    def run(self, name: str, a: dict) -> tuple[str, list[dict]]:
        fn = getattr(self, "t_" + name.replace("-", "_"), None)
        if not fn:
            raise ToolError(f"unknown tool {name}")
        return fn(**{k: v for k, v in (a or {}).items() if v is not None})

    def t_list_dir(self, path: str = ".", **_) -> tuple[str, list[dict]]:
        d = self.path(path)
        if not d.is_dir():
            raise ToolError(f"{path} is not a folder")
        out = []
        for c in sorted(d.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower())):
            if c.name in SKIP_DIRS:
                continue
            out.append(c.name + "/" if c.is_dir() else f"{c.name}  ({c.stat().st_size} bytes)")
        return ("\n".join(out[:500]) or "(empty)"), [{"path": self.rel(d), "op": "search"}]

    def t_find_files(self, pattern: str, path: str = ".", **_) -> tuple[str, list[dict]]:
        base = self.path(path)
        pat = pattern.replace("\\", "/")
        hits = []
        for f in self.walk(base):
            r = f.relative_to(base).as_posix()
            if fnmatch.fnmatch(r, pat) or fnmatch.fnmatch(f.name, pat) or (pat.startswith("**/") and fnmatch.fnmatch(r, pat[3:])):
                hits.append(self.rel(f))
                if len(hits) >= 300:
                    break
        return ("\n".join(hits) or "no files match"), [{"path": self.rel(base), "op": "search"}]

    def t_search(self, pattern: str, path: str = ".", glob: str = "", ignore_case: bool = False, **_) -> tuple[str, list[dict]]:
        try:
            rx = re.compile(pattern, re.I if ignore_case else 0)
        except re.error as e:
            raise ToolError(f"bad regex: {e}")
        base = self.path(path)
        targets = [base] if base.is_file() else self.walk(base)
        out = []
        for f in targets:
            if glob and not fnmatch.fnmatch(f.name, glob) and not fnmatch.fnmatch(self.rel(f), glob):
                continue
            txt = self.text_of(f)
            if txt is None:
                continue
            for i, line in enumerate(txt.splitlines(), 1):
                if rx.search(line):
                    out.append(f"{self.rel(f)}:{i}: {line.strip()[:240]}")
                    if len(out) >= 200:
                        return "\n".join(out) + "\n(first 200 matches)", [{"path": self.rel(base), "op": "search"}]
        return ("\n".join(out) or "no matches"), [{"path": self.rel(base), "op": "search"}]

    def t_read_file(self, path: str, offset: int = 1, limit: int = 400, **_) -> tuple[str, list[dict]]:
        f = self.path(path)
        if f.is_dir():
            raise ToolError(f"{path} is a folder; use list_dir")
        txt = self.text_of(f)
        if txt is None:
            raise ToolError(f"{path} is binary or larger than 1 MB")
        lines = txt.splitlines()
        offset = max(1, int(offset or 1))
        limit = max(1, min(2000, int(limit or 400)))
        part = lines[offset - 1: offset - 1 + limit]
        body = "\n".join(f"{offset + i:>5}  {l}" for i, l in enumerate(part))
        if len(body) > 60000:
            body = body[:60000] + "\n… (cut at 60000 characters)"
        more = len(lines) - (offset - 1 + len(part))
        if more > 0:
            body += f"\n… {more} more lines (total {len(lines)}); read again with offset={offset + len(part)}"
        return body or "(empty file)", [{"path": self.rel(f), "op": "read"}]

    def t_write_file(self, path: str, content: str, **_) -> tuple[str, list[dict]]:
        f = self.path(path, must_exist=False)
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(content, encoding="utf-8", newline="")
        return f"wrote {self.rel(f)} ({len(content)} characters)", [{"path": self.rel(f), "op": "write"}]

    def t_edit_file(self, path: str, old_text: str, new_text: str, **_) -> tuple[str, list[dict]]:
        f = self.path(path)
        txt = self.text_of(f)
        if txt is None:
            raise ToolError(f"{path} is binary or too large to edit")
        n = txt.count(old_text)
        if n != 1:
            raise ToolError(f"old_text occurs {n} times in {path}; it must occur exactly once")
        f.write_text(txt.replace(old_text, new_text), encoding="utf-8", newline="")
        return f"edited {self.rel(f)}", [{"path": self.rel(f), "op": "write"}]

    def t_git(self, command: str, args: str = "", **_) -> tuple[str, list[dict]]:
        # models often put everything in command ("diff --stat", "git -C <root> status -- x"): accept that too
        try:
            words = shlex.split(f"{command or ''} {args or ''}".replace("\\", "/"), posix=True)
        except ValueError as e:
            raise ToolError(f"bad args: {e}")
        if words and words[0].lower() in ("git", "git.exe"):
            words = words[1:]
        while len(words) >= 2 and words[0] == "-C":   # the tool always runs in the project root
            words = words[2:]
        command, extra = (words[0] if words else ""), words[1:]
        if command not in ("status", "diff", "log", "ls-files", "show"):
            raise ToolError("only status, diff, log, ls-files and show are allowed")
        for x in extra:  # nothing that writes files or runs programs
            if x.startswith(("--output", "-o", "--ext-diff", "--textconv", "-c", "--exec", "--upload-pack")):
                raise ToolError(f"argument not allowed: {x}")
        r = subprocess.run(["git", "--no-pager", "-C", str(self.root), command,
                            *(["--no-ext-diff"] if command in ("diff", "log", "show") else []), *extra],
                           capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=60, creationflags=NO_WINDOW)
        out = (r.stdout + (("\n" + r.stderr) if r.stderr.strip() else "")).strip()
        return (out[:40000] or f"(no output, exit {r.returncode})"), []


# ----------------------------------------------------------------- http
class ApiError(Exception):
    pass


def _request(url: str, key: str, body: dict | None, timeout: float, stream: bool = False):
    headers = {"Content-Type": "application/json", "User-Agent": "TokenOrchestrator/1",
               "Accept": "text/event-stream" if stream else "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    if "openrouter.ai" in url:  # OpenRouter's optional app attribution headers
        headers["X-Title"] = "Token Orchestrator"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if data else "GET")
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        raise ApiError(http_error_text(e.code, e.reason, e.read().decode("utf-8", "replace"))) from None
    except urllib.error.URLError as e:
        raise ApiError(f"cannot reach {url}: {e.reason}") from None


def http_error_text(code: int, reason: str, raw: str) -> str:
    """The whole error: HTTP code, who refused (router or provider), the message, and the full response
    when it holds more than the message."""
    raw = (raw or "").strip()
    msg, origin, extra = "", "", False
    try:
        j = json.loads(raw)
        err = j.get("error") if isinstance(j, dict) else j
        if isinstance(err, list) and err:
            err = err[0].get("error", err[0]) if isinstance(err[0], dict) else err[0]
        if isinstance(err, dict):
            msg = str(err.get("message") or "")
            origin = str(err.get("origin") or "")
            extra = any(k not in ("message", "origin") for k in err) or (isinstance(j, dict) and len(j) > 1)
        elif err:
            msg = str(err)
    except ValueError:
        msg = raw
    head = f"HTTP {code}" + (f" {reason}" if reason and str(reason) not in msg else "")
    if origin:
        head += f" (refused by the {origin}" + (", the company that runs the model)" if origin == "provider" else ")")
    text = head + (f": {msg}" if msg else "")
    if extra or (not msg and raw):
        text += f"\nFull response: {raw[:20000]}"
    if code == 400 and origin == "provider" and msg.strip().lower() in ("bad request", ""):
        text += ("\nThe provider gave no reason. Use Test connection in Settings: it tells whether this model fails "
                 "on any message (pick another model) or only on tool calls.")
    return text


def diagnose(base_url: str, key: str, model: str) -> str:
    """After a refused request: does the model answer a one-line message, and does it accept tool definitions?"""
    try:
        simple_chat(base_url, key, model, "Reply with the single word OK.", timeout=45)
    except ApiError as e:
        return (f"Test: {model} also refuses a one-line message with no tools ({str(e).splitlines()[0]}). So the problem is the model "
                "or its provider, not this app's request: pick another model in Settings (Load list).")
    try:
        tool_chat(base_url, key, model, timeout=45)
    except ApiError as e:
        return (f"Test: {model} answers a plain message but refuses tool definitions ({str(e).splitlines()[0]}). The planner needs tool "
                "calling (to read files and write PLAN.md): pick a model that supports tools.")
    return f"Test: {model} answers both a plain message and one with tools, so the refusal came from the size or content of the real request."


def tool_chat(base_url: str, key: str, model: str, timeout: float = 60) -> str:
    """One tiny request with this app's tool definitions, to see whether the model accepts tools."""
    resp = _request(base_url.rstrip("/") + "/chat/completions", key,
                    {"model": model, "messages": [{"role": "user", "content": "Reply with the single word OK. Do not call any tool."}],
                     "tools": openai_tools(), "tool_choice": "auto"}, timeout)
    with resp:
        j = json.loads(resp.read())
    try:
        m = j["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        raise ApiError(f"unexpected reply: {str(j)[:4000]}")
    return (m.get("content") or "").strip() or ("(called a tool)" if m.get("tool_calls") else "(empty reply)")


def stream_chat(base_url: str, key: str, body: dict, on_open=None, timeout: float = 300):
    """POST /chat/completions with stream=true and yield each JSON chunk."""
    url = base_url.rstrip("/") + "/chat/completions"
    body = dict(body, stream=True)
    try:
        resp = _request(url, key, dict(body, stream_options={"include_usage": True}), timeout, stream=True)
    except ApiError as e:  # a few providers reject stream_options: retry without it
        if "stream_options" not in str(e) and "include_usage" not in str(e):
            raise
        resp = _request(url, key, body, timeout, stream=True)
    if on_open:
        on_open(resp)
    with resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue  # blank keep-alives and ': comment' lines
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                chunk = json.loads(data)
            except ValueError:
                continue
            if isinstance(chunk, dict) and chunk.get("error"):
                err = chunk["error"]
                code = err.get("code") if isinstance(err, dict) else None
                raise ApiError(http_error_text(code if isinstance(code, int) else 0, "", json.dumps(chunk))
                               .replace("HTTP 0", "error in the stream", 1))
            yield chunk


def simple_chat(base_url: str, key: str, model: str, prompt: str, timeout: float = 60) -> str:
    resp = _request(base_url.rstrip("/") + "/chat/completions", key,
                    {"model": model, "messages": [{"role": "user", "content": prompt}]}, timeout)
    with resp:
        j = json.loads(resp.read())
    try:
        return (j["choices"][0]["message"].get("content") or "").strip()
    except (KeyError, IndexError, TypeError):
        raise ApiError(f"unexpected reply: {str(j)[:4000]}")


# models a provider lists that cannot chat or plan (embeddings, safety filters, speech, detectors)
NOT_CHAT = re.compile(r"embed|retriev|rerank|nvclip|\bclip\b|guard|safety|detector|gliner|pii|whisper|tts|"
                      r"translate|moderation|calibration|decider|starcoder|cosmos|lyria|robotics|transcribe|\baqa\b|"
                      r"audio|-live\b|banana|image|computer-use|deep-research|orpheus|dall-e|sora|veo|imagen", re.I)


def provider_of(base_url: str) -> str:
    """Which provider a base URL belongs to (it decides how free / tool support is read from /models)."""
    host = (urllib.parse.urlparse(base_url or "").hostname or "").lower()
    for part, name in (("openrouter.ai", "openrouter"), ("requesty.ai", "requesty"), ("api.nvidia.com", "nvidia"),
                       ("groq.com", "groq"), ("generativelanguage.googleapis.com", "google"), ("mistral.ai", "mistral"),
                       ("api.openai.com", "openai"), ("x.ai", "xai"), ("deepseek.com", "deepseek"),
                       ("anthropic.com", "anthropic")):
        if host == part or host.endswith("." + part) or host.endswith(part):
            return name
    if host in ("localhost", "127.0.0.1", "::1") or host.startswith(("192.168.", "10.")) or host.endswith(".local"):
        return "local"
    return "unknown"


# what each provider's free offer is, in one line for the model picker
FREE_NOTE = {
    "openrouter": "OpenRouter: models priced at $0 (the :free ones).",
    "requesty": "Requesty: models priced at $0.",
    "nvidia": "NVIDIA build.nvidia.com: every model is free for development (about 40 requests a minute).",
    "groq": "Groq: every model is free on the free plan (small per-minute and daily limits).",
    "google": "Google AI Studio: Gemma is free only; Gemini models are free only while your Google project has no billing.",
    "mistral": "Mistral: models your key can use on the free Experiment plan (each one is tested).",
    "local": "A server on your own machine or network: free.",
    "openai": "OpenAI has no free models.", "xai": "xAI has no free models.",
    "deepseek": "DeepSeek has no free models.", "anthropic": "Anthropic has no free models.",
    "unknown": "This provider does not say which models are free.",
}


def _zero(*vals) -> bool:
    try:
        return bool(vals) and all(v is not None and float(v) == 0 for v in vals)
    except (TypeError, ValueError):
        return False


def model_catalog(base_url: str, key: str, timeout: float = 20) -> tuple[str, list[dict]]:
    """The provider's chat models, each with free ("yes" / "plan" = free on a free-plan key / "no" / "?") and
    tools (True / False / None = unknown: test it). Read from the provider's own /models data."""
    prov = provider_of(base_url)
    resp = _request(base_url.rstrip("/") + "/models", key, None, timeout)
    with resp:
        j = json.loads(resp.read())
    items = j.get("data") if isinstance(j, dict) else j
    out, seen = [], set()
    for m in items or []:
        m = m if isinstance(m, dict) else {"id": str(m)}
        mid = (m.get("id") or "").removeprefix("models/")
        if not mid or mid in seen or NOT_CHAT.search(mid) or m.get("active") is False:
            continue
        seen.add(mid)
        free, tools = "?", None
        if prov == "openrouter":
            pr = m.get("pricing") or {}
            free = "yes" if _zero(pr.get("prompt"), pr.get("completion")) else "no"
            tools = "tools" in (m.get("supported_parameters") or [])
        elif prov == "requesty":
            free = "yes" if _zero(m.get("input_price"), m.get("output_price")) else "no"
            tools = m.get("supports_tool_calling") if isinstance(m.get("supports_tool_calling"), bool) else None
        elif prov == "groq":
            free, tools = "yes", "tools" in (m.get("supported_features") or [])
        elif prov == "nvidia" or prov == "local":
            free = "yes"
        elif prov == "google":
            free = "yes" if mid.startswith("gemma") else "plan"
        elif prov == "mistral":
            free = "plan"
            caps = m.get("capabilities") or {}
            if caps:
                if caps.get("completion_chat") is False:
                    continue
                tools = bool(caps.get("function_calling"))
        elif prov in ("openai", "xai", "deepseek", "anthropic"):
            free = "no"
        out.append({"id": mid, "free": free, "tools": tools,
                    # a free model that may take tools gets one tiny test call: listed support is not proof
                    "test": free in ("yes", "plan") and tools is not False})
    out.sort(key=lambda x: x["id"].lower())
    return prov, out


def list_models(base_url: str, key: str, timeout: float = 15) -> list[str]:
    resp = _request(base_url.rstrip("/") + "/models", key, None, timeout)
    with resp:
        j = json.loads(resp.read())
    items = j.get("data") if isinstance(j, dict) else j
    out = []
    for m in items or []:
        mid = m.get("id") if isinstance(m, dict) else str(m)
        if mid and not NOT_CHAT.search(mid):
            out.append(mid.removeprefix("models/"))
    return sorted(set(out))
