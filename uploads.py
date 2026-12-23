"""Files and pictures attached to a prompt.

Stored under state/uploads/<id>/<name> (outside the project, so nothing lands in git).
  * Claude Code planner: gets the absolute paths and opens them with its Read tool
    (Read understands images and PDFs); the folder is passed with --add-dir.
  * Cloud planner: images go inline as image_url parts (data URLs), text files are
    inlined as text, other files are only named (the model cannot open them).
History keeps a small reference ("upload:<id>", "upload_text:<id>") instead of the contents; it is
expanded for the whole request that sent the file (the app's own follow-up messages included), and
earlier requests get a one-line note instead.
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

from context_budget import request_start

MAX_FILE = 25 * 1024 * 1024          # per file
MAX_FILES = 10                       # per message
MAX_INLINE_TEXT = 60_000             # chars of one text file given to a cloud model
MAX_INLINE_TOTAL = 150_000
TEXT_REF = "upload_text:"
OLD_INLINE = "===== attached file: "     # how text files were kept in history before references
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
    parts, notes = [], []
    for f in files:
        if f["kind"] == "image" and f["size"] <= MAX_CLOUD_IMAGE:
            parts.append({"type": "image_url", "image_url": {"url": "upload:" + f["id"]}, "_name": f["name"]})
            notes.append(f"- {f['name']} (picture, shown below)")
        elif f["kind"] == "text":
            notes.append(f"- {f['name']} (text file, contents below)")
            parts.append({"type": "text", "text": TEXT_REF + f["id"], "_name": f["name"], "_size": f["size"]})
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


def _text_ref(p: dict) -> bool:
    return p.get("type") == "text" and str(p.get("text") or "").startswith(TEXT_REF)


def _text_chars(p: dict) -> int:
    """Characters a text attachment takes when it is given to the model."""
    if _text_ref(p):
        return min(MAX_INLINE_TEXT, int(p.get("_size") or 0))
    t = str(p.get("text") or "")
    return len(t) if p.get("type") == "text" and t.startswith(OLD_INLINE) else 0


def attached_chars(history: list[dict], request: int, limit: int = MAX_INLINE_TOTAL) -> tuple[int, int]:
    """(characters the current request's text files add, characters left out because they belong to earlier ones)."""
    now = old = 0
    for i, m in enumerate(history):
        if m.get("role") == "user" and isinstance(m.get("content"), list):
            n = sum(_text_chars(p) for p in m["content"])
            if i == request:
                now += min(n, limit)
            else:
                old += min(n, MAX_INLINE_TOTAL)
    return now, old


def expand_history(store: Store, history: list[dict], limit: int = MAX_INLINE_TOTAL, keep_old: bool = False) -> list[dict]:
    """File contents for the current request; a short note for the files of earlier ones (unless keep_old)."""
    current = request_start(history)
    out = []
    for i, m in enumerate(history):
        c = m.get("content")
        if m.get("role") != "user" or not isinstance(c, list):
            out.append(m)
            continue
        parts, budget = [], limit
        for p in c:
            name = p.get("_name", "")
            if p.get("type") == "image_url" and str(p.get("image_url", {}).get("url", "")).startswith("upload:"):
                url = _data_url(store, p["image_url"]["url"][7:]) if i == current else None
                parts.append({"type": "image_url", "image_url": {"url": url}} if url else
                             {"type": "text", "text": f"[picture {name} was attached here earlier]"})
            elif _text_ref(p) and (i == current or keep_old):
                f = store.get(p["text"][len(TEXT_REF):])
                try:
                    body = Path(f["path"]).read_text(encoding="utf-8", errors="replace") if f else None
                except OSError:
                    body = None
                if body is None:
                    parts.append({"type": "text", "text": f"[attached text file {name} is no longer available]"})
                    continue
                cut = body[:min(MAX_INLINE_TEXT, max(0, budget))]
                budget -= len(cut)
                more = f"\n[... {len(body) - len(cut)} more characters not included]" if len(cut) < len(body) else ""
                parts.append({"type": "text", "text": f"{OLD_INLINE}{name} =====\n{cut}{more}"})
            elif _text_chars(p) and i != current and not keep_old:
                name = name or p["text"][len(OLD_INLINE):].split(" =====", 1)[0]
                parts.append({"type": "text", "text": f"[attached text file {name} was shown in an earlier turn]"})
            else:
                parts.append({k: v for k, v in p.items() if not k.startswith("_")})
        out.append({**m, "content": parts})
    return out
