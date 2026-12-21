"""Files and pictures attached to a prompt.

Stored under state/uploads/<id>/<name> (outside the project, so nothing lands in git).
  * Claude Code planner: gets the absolute paths and opens them with its Read tool
    (Read understands images and PDFs); the folder is passed with --add-dir.
  * Cloud planner: images go inline as image_url parts (data URLs), text files are
    inlined as text, other files are only named (the model cannot open them).
History keeps a small reference ("upload:<id>") instead of the bytes; it is expanded
for the turn that sent the file, and older turns get a one-line note instead.
"""
from __future__ import annotations

import base64
import json
import mimetypes
import re
import secrets
import shutil
import time
from pathlib import Path

MAX_FILE = 25 * 1024 * 1024          # per file
MAX_FILES = 10                       # per message
MAX_INLINE_TEXT = 60_000             # chars of one text file given to a cloud model
MAX_INLINE_TOTAL = 150_000
MAX_CLOUD_IMAGE = 15 * 1024 * 1024   # providers reject bigger images
IMAGE_TYPES = {"image/png", "image/jpeg", "image/gif", "image/webp"}
TEXT_EXT = {".txt", ".md", ".py", ".js", ".ts", ".tsx", ".jsx", ".json", ".jsonl", ".csv", ".tsv", ".html", ".htm",
            ".css", ".xml", ".yaml", ".yml", ".toml", ".ini", ".cfg", ".log", ".sh", ".ps1", ".bat", ".cmd", ".c",
            ".h", ".cpp", ".hpp", ".cs", ".java", ".kt", ".go", ".rs", ".rb", ".php", ".sql", ".lua", ".swift",
            ".vue", ".svelte", ".svg", ".env.example", ".gitignore", ".dockerfile", ".r", ".m", ".scala", ".dart"}


class UploadError(Exception):
    pass


def safe_name(name: str) -> str:
    name = Path(str(name or "file").replace("\\", "/")).name
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .")
    return (name or "file")[:120]


def kind_of(name: str, ctype: str) -> str:
    ctype = (ctype or mimetypes.guess_type(name)[0] or "").lower()
    if ctype in IMAGE_TYPES:
        return "image"
    ext = Path(name).suffix.lower()
    if ext in TEXT_EXT or ctype.startswith("text/") or name.lower() in ("dockerfile", "makefile", "license", "readme"):
        return "text"
    if ext == ".pdf" or ctype == "application/pdf":
        return "pdf"
    return "binary"


class Store:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)

    def save(self, name: str, ctype: str, data: bytes) -> dict:
        if not data:
            raise UploadError("empty file")
        if len(data) > MAX_FILE:
            raise UploadError(f"{name}: too big ({len(data) // 1048576} MB, the limit is {MAX_FILE // 1048576} MB)")
        name = safe_name(name)
        uid = secrets.token_hex(6)
        d = self.root / uid
        d.mkdir(parents=True)
        (d / name).write_bytes(data)
        meta = {"id": uid, "name": name, "size": len(data), "type": (ctype or mimetypes.guess_type(name)[0] or
                "application/octet-stream").split(";")[0].strip().lower(), "kind": kind_of(name, ctype), "t": time.time()}
        if meta["kind"] == "image" and meta["type"] not in IMAGE_TYPES:
            meta["type"] = mimetypes.guess_type(name)[0] or "image/png"
        (d / "meta.json").write_text(json.dumps(meta), encoding="utf-8")
        return self.public(meta)

    def get(self, uid: str) -> dict | None:
        if not re.fullmatch(r"[0-9a-f]{12}", str(uid or "")):
            return None
        try:
            meta = json.loads((self.root / uid / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        meta["path"] = str(self.root / uid / meta["name"])
        return meta

    @staticmethod
    def public(meta: dict) -> dict:
        return {k: meta[k] for k in ("id", "name", "size", "type", "kind")} | {"url": f"/api/upload/{meta['id']}/{meta['name']}"}

    def resolve(self, ids) -> list[dict]:
        out = []
        for uid in list(ids or [])[:MAX_FILES]:
            m = self.get(uid)
            if not m:
                raise UploadError(f"attachment {uid} not found (upload it again)")
            out.append(m)
        return out

    def prune(self, days: float = 14) -> None:
        cutoff = time.time() - days * 86400
        for d in self.root.iterdir() if self.root.is_dir() else []:
            try:
                if d.is_dir() and d.stat().st_mtime < cutoff:
                    shutil.rmtree(d, ignore_errors=True)
            except OSError:
                pass


def size_label(n: int) -> str:
    return f"{n / 1048576:.1f} MB" if n >= 1048576 else f"{max(1, n // 1024)} KB"


# ------------------------------------------------------------------ Claude Code
def claude_note(files: list[dict]) -> str:
    lines = [f"- {f['path']}  ({f['kind']}, {size_label(f['size'])})" for f in files]
    return ("\n\n[Attached by the user: open each one with the Read tool before you answer; "
            "Read shows pictures and PDFs too]\n" + "\n".join(lines))


# ------------------------------------------------------------------ cloud (OpenAI-compatible)
def cloud_content(text: str, files: list[dict]) -> list | str:
    """User message content with references (expanded by expand_history)."""
    if not files:
        return text
    parts, notes, budget = [], [], MAX_INLINE_TOTAL
    for f in files:
        if f["kind"] == "image" and f["size"] <= MAX_CLOUD_IMAGE:
            parts.append({"type": "image_url", "image_url": {"url": "upload:" + f["id"]}, "_name": f["name"]})
            notes.append(f"- {f['name']} (picture, shown below)")
        elif f["kind"] == "text":
            try:
                body = Path(f["path"]).read_text(encoding="utf-8", errors="replace")
            except OSError:
                body = ""
            cut = body[:min(MAX_INLINE_TEXT, max(0, budget))]
            budget -= len(cut)
            more = f"\n[... {len(body) - len(cut)} more characters not included]" if len(cut) < len(body) else ""
            notes.append(f"- {f['name']} (text file, contents below)")
            parts.append({"type": "text", "text": f"===== attached file: {f['name']} =====\n{cut}{more}"})
        else:
            notes.append(f"- {f['name']} ({f['kind']}, {size_label(f['size'])}): you cannot open this file type; "
                         "say so if it matters")
    head = {"type": "text", "text": text + "\n\n[Attached by the user]\n" + "\n".join(notes)}
    return [head] + parts


def _data_url(store: Store, uid: str) -> str | None:
    m = store.get(uid)
    if not m:
        return None
    try:
        data = Path(m["path"]).read_bytes()
    except OSError:
        return None
    return f"data:{m['type']};base64," + base64.b64encode(data).decode("ascii")


def expand_history(store: Store, history: list[dict]) -> list[dict]:
    """Bytes for the newest user message's pictures; a short note for older ones."""
    last_user = max((i for i, m in enumerate(history) if m.get("role") == "user"), default=-1)
    out = []
    for i, m in enumerate(history):
        c = m.get("content")
        if m.get("role") != "user" or not isinstance(c, list):
            out.append(m)
            continue
        parts = []
        for p in c:
            if p.get("type") == "image_url" and str(p.get("image_url", {}).get("url", "")).startswith("upload:"):
                url = _data_url(store, p["image_url"]["url"][7:]) if i == last_user else None
                parts.append({"type": "image_url", "image_url": {"url": url}} if url else
                             {"type": "text", "text": f"[picture {p.get('_name', '')} was attached here earlier]"})
            else:
                parts.append({k: v for k, v in p.items() if not k.startswith("_")})
        out.append({**m, "content": parts})
    return out
