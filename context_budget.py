"""Keeps the planner's conversation small, and works out what that saves.

Pure functions plus a small ledger; nothing here talks to a model. Used by all three planner kinds:
  * briefing: the first message of a conversation carries the whole project briefing in the system prompt, which then
    stays frozen (a changed system prompt throws away the provider's cache of the whole conversation, and Claude
    Code ignores a changed one anyway). Later messages carry only the lines that changed (delta).
  * history (cloud API planner only; Claude Code and OpenCode keep their own): build_history.
  * fresh start: after a finished task the next request may start a new conversation with a short recap (reset_due).
  * Ledger: what each turn really used, next to an estimate of what it would have used without the above.
"""
from __future__ import annotations

import difflib
import json
import re
import threading
import time
from pathlib import Path

APP = "[Token Orchestrator]"          # how every message written by the app itself starts
UPDATE_HEAD = "===== BRIEFING UPDATE (from Token Orchestrator: newer than the project briefing) ====="
UPDATE_END = "===== END OF UPDATE ====="
UPDATE_RE = re.compile(r"\n*" + re.escape(UPDATE_HEAD) + r".*?" + re.escape(UPDATE_END), re.S)
CACHE_TTL_S = 3600                    # Claude Code caches a conversation for an hour
# The Savings tab's switches, kept apart for Claude Code and all other planners (config.json: "savers"). What costs Claude
# extra is off for it: in replays of real threads a fresh start in the middle of the work did not earn its price back.
SAVERS = {"claude": {"fresh": True, "mid": False, "lean": True, "plan": True, "state": True, "brief": False},
          "other": {"fresh": True, "plan": False, "state": True, "brief": True, "files": True, "writes": True}}
DEFAULTS = {"auto": True, "claude": 100_000, "claude_idle": 50_000, "other": 80_000,
            "notify": 120_000}           # say when a fresh start would likely pay off (0 = never); only tells, never acts


# ----------------------------------------------------------------- briefing
def trim_log(text: str, keep: int = 20) -> str:
    """Brain.md "Recent changes" / STATE.md "Done log": only the newest `keep` entries (they are appended at the end)."""
    lines = text.splitlines()
    out: list[str] = []
    i = 0
    while i < len(lines):
        out.append(lines[i])
        if re.match(r"#+\s*(recent changes|done log)\b", lines[i], re.I):
            j = i + 1
            while j < len(lines) and not lines[j].startswith("#"):
                j += 1
            body = lines[i + 1:j]
            starts = [k for k, l in enumerate(body) if re.match(r"[-*] ", l)]
            if len(starts) > keep:
                top = min(3, keep // 4)      # some agents add at the top instead: keep a few of those too
                cut = len(starts) - (keep - top)
                out += body[:starts[top]] + [f"(… {cut - top} older entries left out)"] + body[starts[cut]:]
            else:
                out += body
            i = j
            continue
        i += 1
    return "\n".join(out)


def delta(old: dict[str, str], new: dict[str, str]) -> tuple[str, list[dict]]:
    """What changed between two briefings, as text for the next message, and which sections that was."""
    parts, items = [], []
    for name, body in new.items():
        was = old.get(name)
        if was == body:
            continue
        text, note = body.rstrip(), "new version"
        if was is not None:
            d = [l for l in difflib.unified_diff(was.splitlines(), body.splitlines(), lineterm="", n=0)
                 if not l.startswith(("---", "+++", "@@"))]
            short = "\n".join(d)
            if not short:          # only line endings or trailing blanks
                continue
            if len(short) < 0.6 * len(text):
                text, note = short, "changed lines: + is new, - is gone"
        else:
            note = "not in the briefing before"
        parts.append(f"----- {name} ({note}) -----\n{text}")
        items.append({"name": name, "lines": text.count("\n") + 1, "chars": len(text), "note": note})
    for name in old:
        if name not in new:
            parts.append(f"----- {name} -----\n(no longer part of the briefing)")
            items.append({"name": name, "lines": 1, "chars": 0, "note": "gone"})
    if not parts:
        return "", []
    return f"\n\n{UPDATE_HEAD}\n" + "\n".join(parts) + f"\n{UPDATE_END}", items


def recap_text(recaps: list[dict]) -> str:
    """The last few requests, for a planner that starts with an empty conversation."""
    out = []
    for i, r in enumerate(recaps):
        last = i == len(recaps) - 1
        out.append(f"- User asked: {clip(r.get('ask'), 700 if last else 300)}\n"
                   f"  You answered: {clip(r.get('reply'), 1500 if last else 400)}"
                   + (f"\n  Files changed: {', '.join(r['files'][:15])}" if r.get("files") else ""))
    return "\n".join(out)


def clip(t, n: int) -> str:
    t = " ".join(str(t or "").split())
    return t if len(t) <= n else t[:n].rstrip() + " …"


def reset_due(kind: str, ctx: int, idle_s: float, finished: bool, cfg: dict | None = None) -> bool:
    """Should the next request start a fresh conversation? Only after a finished task. A fresh start is not free: the
    briefing has to be read (and, with Claude, cached at 2x the input price) again, while a cached conversation is
    cheap to carry. So Claude restarts when the conversation is big, or smaller but no longer cached."""
    c = {**DEFAULTS, **(cfg or {})}
    if not c["auto"] or not finished:
        return False
    if kind == "claude":
        return ctx >= (c["claude_idle"] if idle_s > CACHE_TTL_S else c["claude"])
    return ctx >= c["other"]


def is_finished(ctx: dict, idle_s: float) -> bool:
    """Finished work, or a question that was answered and then left alone until the cache ran out. While the cache is
    warm an answer stays open: the next message is likely about it, and a recap would not hold all of it."""
    return bool(ctx.get("finished") or (ctx.get("answered") and idle_s > CACHE_TTL_S))


def notify_due(ctx: dict, cfg: dict | None = None) -> bool:
    """Tell the user that a fresh start would likely pay off? Once per conversation, and only between tasks: in the
    middle of one, the recap would lose what the next step needs."""
    at = {**DEFAULTS, **(cfg or {})}["notify"]
    return bool(at and not ctx.get("notified") and (ctx.get("finished") or ctx.get("answered")) and (ctx.get("ctx") or 0) >= at)


# ----------------------------------------------------------------- cloud history
def _first_text(m: dict) -> str:
    c = m.get("content")
    if isinstance(c, list):
        c = next((p.get("text") or "" for p in c if p.get("type") == "text"), "")
    return c if isinstance(c, str) else ""


def request_start(h: list[dict]) -> int:
    """Index of the message that holds what the user asked last (later messages from the app belong to it)."""
    users = [i for i, m in enumerate(h) if m.get("role") == "user"]
    for i in reversed(users):
        if isinstance(h[i].get("content"), list) or not _first_text(h[i]).startswith(APP):
            return i
    return users[0] if users else 0


def _size(ms: list[dict]) -> int:
    return sum(len(json.dumps(m, ensure_ascii=False)) for m in ms)


def step_saved(ctx: int, *, out: int = 0, new: int = 0, kind: str = "claude", rates: tuple | None = None) -> dict:
    """One request to the model that did not have to be made: it would have read the conversation (ctx tokens) again,
    and written `out` and added `new` tokens."""
    r_in, r_out, r_read = rates or (0, 0, 0)
    write = r_in * (2 if kind == "claude" else 1)
    return {"tokens": ctx + new, "full": new, "usd": (ctx * r_read + out * r_out + new * write) / 1e6}


def _short_app_message(m: dict) -> tuple[dict, int]:
    """An app message of an earlier turn (coder summary, build output): its first lines say enough by now."""
    c = m.get("content")
    if not isinstance(c, str) or not c.startswith(APP):
        return m, 0
    upd = "".join(UPDATE_RE.findall(c))          # what it said about the project is still needed
    body = UPDATE_RE.sub("", c)
    if len(body) <= 600:
        return m, 0
    head = "\n".join(body.split("\n")[:2])[:400]
    new = head + "\n[… the rest of this app message was left out: it is from an earlier turn]" + upd
    return dict(m, content=new), len(c) - len(new)


def _short_call_args(m: dict) -> tuple[dict, int]:
    """File contents the model wrote some steps ago: they are in the file now."""
    calls, saved = [], 0
    for tc in m.get("tool_calls") or []:
        fn = tc.get("function") or {}
        args = fn.get("arguments") or ""
        if fn.get("name") in ("write_file", "edit_file") and len(args) > 500 and not tc.get("extra_content"):
            try:                                   # extra_content: Gemini signs its calls, leave those alone
                a = json.loads(args)
                short = json.dumps({k: v if not isinstance(v, str) or len(v) <= 200 else
                                    f"[{len(v)} characters, already saved: read the file if you need them]"
                                    for k, v in a.items()}, ensure_ascii=False)
            except (ValueError, AttributeError):
                short = args
            if len(short) < len(args):
                saved += len(args) - len(short)
                tc = {**tc, "function": {**fn, "arguments": short}}
        calls.append(tc)
    return (dict(m, tool_calls=calls), saved) if saved else (m, 0)


def _earlier(h: list[dict], shrink: bool = True) -> tuple[list[dict], int]:
    """Finished turns: only what was said, no tool traffic."""
    out, saved = [], 0
    for m in h:
        role = m.get("role")
        if role == "tool":
            continue
        if role == "assistant":
            if not m.get("content"):
                continue
            m = {"role": "assistant", "content": m["content"]}
        elif role == "user":
            m, s = _short_app_message(m) if shrink else (m, 0)
            saved += s
        out.append(m)
    return out, saved


def _current(cur: list[dict], keep_steps: int, head: int, shrink: bool = True) -> tuple[list[dict], int]:
    """The running turn: the last `keep_steps` tool steps whole, older results and written contents as short stubs."""
    steps, cut = 0, 0
    for i in range(len(cur) - 1, -1, -1):
        if cur[i].get("role") == "assistant" and cur[i].get("tool_calls"):
            steps += 1
            if steps == keep_steps:
                cut = i
                break
    out, saved = [], 0
    for i, m in enumerate(cur):
        c = m.get("content")
        if i < cut:
            if m.get("role") == "tool" and isinstance(c, str) and len(c) > head + 80:
                m = dict(m, content=f"{c[:head]}\n… [{len(c)} characters, shown to you in an earlier step; "
                                    "call the tool again only if you really need it]")
            elif m.get("tool_calls") and shrink:
                m, s = _short_call_args(m)
                saved += s
        out.append(m)
    return out, saved


def build_history(h: list[dict], turn_start: int, *, tight: bool = False, limit: int = 160_000,
                  attached: int = 0, shrink: bool = True) -> tuple[list[dict], dict]:
    """What the model is sent, not what is stored (every step re-sends the whole conversation).
    `attached` = characters the current request's attachments add when expanded. The user's current request is never
    dropped: earlier turns go first, then old tool results of this turn shrink, then the big recent ones are cut."""
    req = min(request_start(h), turn_start)
    before, s1 = _earlier(h[:req], shrink)
    mid, s2 = _earlier(h[req:turn_start], shrink)
    keep, head = (1, 0) if tight else (3, 300)
    cur, s3 = _current(h[turn_start:], keep, head, shrink)
    dropped = 0
    room = limit - attached
    while before and _size(before) + _size(mid) + _size(cur) > room:
        before.pop(0)
        dropped += 1
        while before and before[0].get("role") != "user":
            before.pop(0)
            dropped += 1
    if _size(mid) + _size(cur) > room and not tight:
        cur, s3 = _current(h[turn_start:], 1, 0, shrink)
    over = _size(mid) + _size(cur) - room
    if over > 0:
        big = [i for i, m in enumerate(cur) if m.get("role") == "tool" and isinstance(m.get("content"), str)
               and len(m["content"]) > 1500]
        if big:
            total = sum(len(json.dumps(cur[i]["content"], ensure_ascii=False)) for i in big)
            share = max(0.0, (total - over) / total)
            for i in big:
                c = cur[i]["content"]
                n = max(1000, int(len(c) * share) - 120)
                if n < len(c):
                    cur[i] = dict(cur[i], content=f"{c[:n]}\n… [cut: {len(c) - n} more characters did not fit; "
                                                  "read a smaller part if you need them]")
    return before + mid + cur, {"saved_chars": s1 + s2 + s3, "dropped": dropped}


def strip_updates(h: list[dict]) -> None:
    """Remove briefing updates from a stored conversation (its system prompt is about to be written anew)."""
    for m in h:
        if m.get("role") != "user":
            continue
        c = m.get("content")
        if isinstance(c, str):
            m["content"] = UPDATE_RE.sub("", c)
        elif isinstance(c, list):
            for p in c:
                if p.get("type") == "text" and isinstance(p.get("text"), str):
                    p["text"] = UPDATE_RE.sub("", p["text"])


# ----------------------------------------------------------------- prices
# $ per 1M tokens: input, output, cache read. A cache write is 2x input when kept for an hour, 1.25x for 5 minutes.
PRICES = {
    "claude-fable-5-2": (8, 40, .2), "claude-fable-5-1": (10, 50, 1), "claude-fable-5": (10, 50, 1),
    "claude-opus-5-6": (4, 20, .2), "claude-opus-5-5": (4, 20, .2), "claude-opus-5": (5, 25, .5),
    "claude-opus-4": (5, 25, .5),
    "claude-sonnet-5-6": (2, 10, .1), "claude-sonnet-5-5": (2, 10, .1), "claude-sonnet-5": (2, 10, .2),
    "claude-sonnet-4": (3, 15, .3), "claude-haiku-4-5": (1, 5, .1),
}


def price(model: str) -> tuple[float, float, float] | None:
    m = str(model or "").lower()
    hits = [k for k in PRICES if m == k or m.startswith((k + "-", k + "["))]
    return PRICES[max(hits, key=len)] if hits else None


# ----------------------------------------------------------------- ledger
OLD_CAP = 160_000        # the old way would have summarised its conversation at about this size: never claim more
CACHED_BASE = 3_000      # tokens a provider still had cached after the briefing (and so the start) had changed
PARTS = ("fresh", "lean", "plan", "state", "brief", "files", "writes")


REREAD = 8_000           # tokens a fresh conversation spends on looking again at files the old one knew
COLD_GROWTH = 15_000     # after an hour's break: start fresh once the conversation grew by this much
LEAN_TOKENS = 11_000     # what Claude Code sends less without the tools the planner cannot use (measured, 2.1.352)


def claude_progress(ctx: dict, rates: tuple | None) -> float | None:
    """How far a Claude conversation is towards the point where starting fresh is cheaper (1 = there): what its
    growth has cost so far, against the price of a new start. None when its start was not measured."""
    if not ctx.get("start") or not rates:
        return None
    need = (int(ctx.get("start_write") or 0) + REREAD) * (2 * rates[0] - rates[2])
    return int(ctx.get("excess") or 0) * rates[2] / need if need > 0 else None


def claude_due(ctx: dict, idle_s: float, cfg: dict, rates: tuple | None) -> bool:
    """reset_due for Claude Code, worked out from what this conversation really costs. Own limits in config.json win."""
    if any(cfg.get(k, DEFAULTS[k]) != DEFAULTS[k] for k in ("claude", "claude_idle")):
        return reset_due("claude", ctx.get("ctx") or 0, idle_s, ctx.get("finished"), cfg)
    p = claude_progress(ctx, rates)
    if p is None:
        return reset_due("claude", ctx.get("ctx") or 0, idle_s, ctx.get("finished"), cfg)
    if not cfg.get("auto", True) or not ctx.get("finished"):
        return False
    if idle_s > CACHE_TTL_S:                       # its cache is gone: all of it would be paid for again
        return ctx["ctx"] > ctx["start"] + COLD_GROWTH
    return p >= 1


def claude_tools(allowed: list[str]) -> tuple[list[str], bool]:
    """The built-in tools the permission rules let the planner use, and whether any rule is about an MCP server."""
    names = [re.split(r"[(\s]", a.strip(), maxsplit=1)[0] for a in allowed if isinstance(a, str) and a.strip()]
    return list(dict.fromkeys(n for n in names if n != "LS" and not n.startswith("mcp__"))), any(n.startswith("mcp__") for n in names)


def account(ctx: dict, *, kind: str, steps: list[dict], now: float, msg_tokens: int, update_tokens: int,
            files_tokens: int = 0, writes_tokens: int = 0, rates: tuple | None = None) -> dict:
    """Compare one finished turn with the way the app worked before.
    steps: [{new, read, write}] for each request to the model. ctx (kept between turns) holds:
      before  size of the conversation that was closed just before this turn (None if it was not)
      carry   tokens the old, never-closed conversation would hold on top of the present one
      upd     tokens of briefing updates in the present conversation (the old way did not send these)
      ctx, last_t   size of the conversation and when it was last used
    Returns {part: {tokens, full, usd}}: what the old way would have used MORE. Negative = the change cost something.
    "full" counts the tokens the provider had to read at full price (not from its cache)."""
    out = {p: {"tokens": 0, "full": 0, "usd": 0.0} for p in PARTS}
    if not steps:
        return out
    n, first = len(steps), steps[0]
    size1 = first["new"] + first["read"] + first["write"]
    r_in, _, r_read = rates or (0, 0, 0)
    r_write = first.get("write_x", 2) * r_in if kind == "claude" else r_in
    extra = r_write - r_read                       # $ more for a token that has to be cached than for a cached one
    idle = now - ctx["last_t"] if ctx.get("last_t") else 0
    cold = kind == "claude" and idle > CACHE_TTL_S
    restarted = ctx.get("before") is not None
    lean = int(ctx.get("lean") or 0) if kind == "claude" else 0
    if restarted:
        ctx["carry"] = int(ctx.get("carry") or 0) + max(0, int(ctx["before"]) + int(ctx.get("lean_was") or 0)
                                                        - int(ctx.get("upd") or 0) + msg_tokens - size1 - lean)
        ctx["before"], ctx["upd"] = None, 0
    began = kind == "claude" and (restarted or not (ctx.get("start") or ctx.get("ctx")))
    if began:
        ctx["start"], ctx["start_write"], ctx["excess"] = size1, first["new"] + first["write"], 0
    if ctx.get("start"):
        ctx["excess"] = int(ctx.get("excess") or 0) + sum(max(0, s["new"] + s["read"] + s["write"] - ctx["start"]) for s in steps)
    carry = ctx["carry"] = min(int(ctx.get("carry") or 0), max(0, OLD_CAP - size1 - lean))
    f = out["fresh"]
    f["tokens"] = carry * n
    f["usd"] = carry * n * r_read / 1e6
    if cold:                                       # an hour without a request: all of it is cached again
        f["full"] += carry
        f["usd"] += carry * extra / 1e6
    elif restarted:                                # the old conversation was still cached; the new start was not
        again = max(0, first["new"] + first["write"] - msg_tokens)
        f["full"] -= again
        f["usd"] -= again * extra / 1e6
    p = out["lean"]
    p["tokens"], p["usd"] = lean * n, lean * n * r_read / 1e6
    if cold or (began and not restarted):          # the old way had to cache this too (after a restart it still was)
        p["full"], p["usd"] = lean, p["usd"] + lean * extra / 1e6
    b = out["brief"]
    ctx["upd"] = int(ctx.get("upd") or 0) + update_tokens
    b["tokens"] = -ctx["upd"] * n
    b["full"] = -update_tokens
    b["usd"] = -(ctx["upd"] * n * r_read + update_tokens * extra) / 1e6
    if kind != "claude" and update_tokens and not restarted:
        # the old way rewrote the system prompt here, so the provider had to read the whole conversation again
        kept = max(0, first["read"] - CACHED_BASE)
        b["full"] += kept
        b["usd"] += kept * (r_in - r_read) / 1e6
    sent = sum(s["new"] + s["read"] + s["write"] for s in steps)      # these would have been cached as often as the rest
    uncached = 1 - sum(s["read"] for s in steps) / sent if sent else 1
    for name, tok in (("files", files_tokens), ("writes", writes_tokens)):
        out[name] = {"tokens": tok, "full": int(tok * uncached), "usd": tok * (uncached * r_in + (1 - uncached) * r_read) / 1e6}
    last = steps[-1]
    ctx["ctx"], ctx["last_t"] = last["new"] + last["read"] + last["write"], now
    return out


class Ledger:
    """state/savings.jsonl: one line per planner turn, over all threads."""

    def __init__(self, path: Path) -> None:
        self.path = Path(path)
        self.lock = threading.Lock()
        self.rows: list[dict] = []
        try:
            for line in self.path.read_text(encoding="utf-8").splitlines():
                try:
                    r = json.loads(line)
                    if isinstance(r, dict) and "parts" in r:
                        self.rows.append(r)
                except ValueError:
                    continue
        except OSError:
            pass

    def add(self, row: dict) -> None:
        with self.lock:
            self.rows.append(row)
            try:
                with self.path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")
            except OSError:
                pass

    def credit(self, part: str, saved: dict, **row) -> None:
        """A request to the model that was not needed: a row without a turn of its own."""
        self.add({"t": round(time.time(), 1), **row, "credit": True, "tokens": 0, "full": 0, "parts": {part: saved}})

    @staticmethod
    def total(rows: list[dict]) -> dict:
        t = {"turns": sum(1 for r in rows if not r.get("credit")), "resets": sum(1 for r in rows if r.get("restarted")),
             "now": {"tokens": 0, "full": 0, "usd": 0.0}, "old": {"tokens": 0, "full": 0, "usd": 0.0},
             "parts": {p: {"tokens": 0, "full": 0, "usd": 0.0} for p in PARTS},
             "priced": any(r.get("usd") is not None for r in rows), "estimated": any(r.get("estimated") for r in rows)}
        for r in rows:
            t["now"]["tokens"] += r["tokens"]
            t["now"]["full"] += r["full"]
            t["now"]["usd"] += r.get("usd") or 0
            for p in PARTS:
                for k in ("tokens", "full", "usd"):
                    if k == "usd" and r.get("usd") is None:
                        continue
                    t["parts"][p][k] += (r["parts"].get(p) or {}).get(k) or 0
        for k in ("tokens", "full", "usd"):
            t["old"][k] = max(0, t["now"][k] + sum(t["parts"][p][k] for p in PARTS))
        return t

    def summary(self, thread: int) -> dict:
        with self.lock:
            rows = list(self.rows)
        mine = [r for r in rows if r.get("thread") == thread]
        reqs: list[dict] = []
        for r in mine:                 # turns of one request together, newest request first
            if not reqs or reqs[-1]["req"] != r.get("req"):
                reqs.append({"req": r.get("req"), "ask": r.get("ask") or "", "t": r["t"], "planner": r.get("planner"), "rows": []})
            reqs[-1]["rows"].append(r)
        return {"thread": self.total(mine), "all": self.total(rows), "since": rows[0]["t"] if rows else None,
                "requests": [{**{k: v for k, v in q.items() if k != "rows"}, **self.total(q["rows"])} for q in reversed(reqs[-30:])]}


def fresh_ctx() -> dict:
    """The state kept for the running conversation (state/context_state.json)."""
    return {"brief": None, "recaps": [], "finished": False, "answered": False, "notified": False, "ctx": 0, "last_t": 0, "before": None, "carry": 0, "upd": 0,
            "cost_sid": "", "cost_seen": 0.0, "handover": False,
            "start": 0, "start_write": 0, "excess": 0, "lean": 0, "lean_was": 0, "args": [], "told": {}, "saved": time.time()}
