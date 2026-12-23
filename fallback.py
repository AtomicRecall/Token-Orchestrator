"""Backup models: what to do when a provider's free credits run out or its model fails.

No app state in here. It provides:
  classify()      what kind of failure an error text is, and until when the model is out
  Limits          remembers which models are out and until when, and how much of a quota is left
  candidates()    the free models that can stand in for the planner or the coder, best first
  handover()      the markdown file a new model gets so it can pick up where the last one stopped
Standard library only.
"""
from __future__ import annotations

import calendar
import json
import re
import threading
import time
from pathlib import Path

import cloud_planner as cp

# How strong and how likely to answer: quick refusals first, models that can queue for minutes later.
# Models in cloud_planner.FREE_MODELS that are not named here come after these.
PLANNER_ORDER = ["gemini/gemini-4-hydrogen", "openrouter/z-ai/glm-5.3:free", "zen/deepseek-v4.1-flash-free",
                 "requesty/nvidia/nemotron-3-ultra-550b-a55b", "nvidia/moonshotai/kimi-k3.1-pro",
                 "nvidia/z-ai/glm-5.3-flash"]
CODER_ORDER = ["nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b", "zen/nemotron-3.5-super-vl-free",
               "zen/deepseek-v4.1-flash-free", "nvidia/qwen/qwen4-35b-a3b", "gemini/gemini-3.8-flash",
               "openrouter/z-ai/glm-5.3:free"]
PER_MODEL_QUOTA = {"gemini"}       # every other provider counts one quota for the whole account

LOW_CLAUDE = 0.90                  # Claude reports how much of its limit is used: warn from here
LOW_LEFT = 0.20                    # providers that count requests: warn when this share is left

KIND_TEXT = {"quota": "free credits used up", "busy": "overloaded or not answering", "key": "API key missing or refused",
             "gone": "model not available", "size": "request too large for it", "other": "failed"}
# how long a model is left alone when the provider does not say when it is back
COOL_S = {"quota": 3600, "busy": 300, "key": 86400, "gone": 86400, "size": 600, "other": 300}

QUOTA_RE = re.compile(r"per.?day|\bdaily\b|\(tpd\)|\(rpd\)|quota|insufficient.{0,12}(?:credit|balance|fund)|out of (?:extra )?(?:usage|credits)"
                      r"|usage limit|free usage|FreeUsageLimit|GoUsageLimit|hit your .{0,24}limit|spend limit|payment required|HTTP 402", re.I)
KEY_RE = re.compile(r"HTTP 40[13]\b|api key|unauthorized|invalid x-api-key|/login|oauth token|not logged in|authentication", re.I)
GONE_RE = re.compile(r"HTTP (?:404|410)\b|model.{0,40}(?:not found|does not exist|no longer|deprecated)|no endpoints found|DEGRADED", re.I)
SIZE_RE = re.compile(r"HTTP 413\b|too large|context length|maximum context|prompt is too long", re.I)
BUSY_RE = re.compile(r"HTTP (?:408|409|425|429|5\d\d)\b|\b(?:429|500|502|503|504|529)\b|rate.?limit|too many requests|high demand|overloaded"
                     r"|unavailable|timed? ?out|timeout|cannot reach|connection|stream broke|getaddrinfo|no answer|rate-limiting", re.I)


def classify(err: str) -> str:
    """quota | key | gone | size | busy | other"""
    e = err or ""
    per_minute = re.search(r"per.?minute|\(tpm\)|\(rpm\)", e, re.I) and not re.search(r"per.?day|\(tpd\)|\(rpd\)", e, re.I)
    if SIZE_RE.search(e):
        return "size"
    if QUOTA_RE.search(e) and not per_minute:
        return "quota"
    for kind, rx in (("gone", GONE_RE), ("key", KEY_RE), ("busy", BUSY_RE)):
        if rx.search(e):
            return kind
    return "other"


def next_utc(hour: int, now: float) -> float:
    d = time.gmtime(now)
    t = calendar.timegm((d.tm_year, d.tm_mon, d.tm_mday, hour, 0, 0))
    return float(t if t > now else t + 86400)


def back_at(kind: str, preset: str, err: str = "", now: float | None = None) -> float:
    """When the model can be tried again (epoch seconds): what the provider said, else its known reset, else a guess."""
    now = now or time.time()
    if kind in ("quota", "busy"):
        m = re.search(r"X-RateLimit-Reset\W{1,6}(\d{10,13})", err or "", re.I)
        if m:
            t = float(m.group(1)) / (1000 if len(m.group(1)) > 11 else 1)
            if now < t < now + 40 * 86400:
                return t
        m = re.search(r"try again in\s*(?:(\d+)h)?\s*(?:(\d+)m(?!s))?\s*(?:([\d.]+)s)?", err or "", re.I)
        if m and any(m.groups()):
            return now + int(m.group(1) or 0) * 3600 + int(m.group(2) or 0) * 60 + float(m.group(3) or 0) + 5
    if kind == "quota" and preset == "openrouter":
        return next_utc(0, now)          # free requests are counted per UTC day
    if kind == "quota" and preset == "gemini":
        return next_utc(8, now)          # midnight Pacific time (an hour late in summer)
    return now + COOL_S.get(kind, 300)


def when(t: float, now: float | None = None) -> str:
    """A reset time in plain words, in local time."""
    now = now or time.time()
    if not t or t <= now:
        return "now"
    if t - now < 3600:
        return f"in {max(1, round((t - now) / 60))} min"
    lt = time.localtime(t)
    clock = time.strftime("%H:%M", lt)
    if lt.tm_yday == time.localtime(now).tm_yday and t - now < 86400:
        return f"today at {clock}"
    return time.strftime("%a %d %b", lt) + f" at {clock}"


class Limits:
    """Which models are out (and until when) and how much of each known quota is left. Kept in state/limits.json."""

    def __init__(self, path: Path) -> None:
        self.path, self.lock = path, threading.RLock()
        self.out: dict[str, dict] = {}
        self.left: dict[str, dict] = {}
        self.warned: dict[str, float] = {}     # quota name -> reset time of the window already warned about
        try:
            d = json.loads(path.read_text(encoding="utf-8"))
            self.out, self.left, self.warned = d.get("out") or {}, d.get("left") or {}, d.get("warned") or {}
        except (OSError, ValueError, AttributeError):
            pass

    def save(self) -> None:
        try:
            self.path.parent.mkdir(exist_ok=True)
            self.path.write_text(json.dumps({"out": self.out, "left": self.left, "warned": self.warned}, indent=1), encoding="utf-8")
        except OSError:
            pass

    @staticmethod
    def scope(cid: str, kind: str) -> str:
        """A used-up quota or a bad key takes out the whole provider, anything else only that model."""
        preset = cid.split("/", 1)[0]
        if kind == "key" or (kind == "quota" and preset not in PER_MODEL_QUOTA):
            return preset
        return cid

    def block(self, cid: str, kind: str, text: str = "", until: float = 0) -> dict:
        now = time.time()
        if until <= now:
            until = back_at(kind, cid.split("/", 1)[0], text, now)
        e = {"kind": kind, "until": max(until, now + 60), "text": (text or "").splitlines()[0][:300] if text else "", "at": now}
        with self.lock:
            self.out[self.scope(cid, kind)] = e
            self.save()
        return e

    def blocked(self, cid: str) -> dict | None:
        now = time.time()
        with self.lock:
            hits = [e for k in (cid, cid.split("/", 1)[0]) if (e := self.out.get(k)) and e.get("until", 0) > now]
        return max(hits, key=lambda e: e["until"]) if hits else None

    def clear(self, cid: str = "") -> None:
        with self.lock:
            if cid:
                self.out.pop(cid, None)
                self.out.pop(cid.split("/", 1)[0], None)
            else:
                self.out.clear()
            self.save()

    def note(self, preset: str, used: float, resets: float, label: str) -> None:
        """How much of a quota is used (0..1), as the provider itself reports it."""
        with self.lock:
            self.left[preset] = {"used": round(float(used), 4), "resets": float(resets or 0), "label": label, "at": time.time()}
            self.save()

    def quota(self, preset: str) -> dict | None:
        with self.lock:
            q = self.left.get(preset)
        return q if q and (not q["resets"] or q["resets"] > time.time()) else None

    def low(self, preset: str) -> dict | None:
        """The quota when it is nearly used up and nobody was told yet in this window (asking marks it as told)."""
        q = self.quota(preset)
        if not q or q["used"] < (LOW_CLAUDE if preset == "claude" else 1 - LOW_LEFT):
            return None
        with self.lock:
            if abs(self.warned.get(preset, 0) - q["resets"]) < 120:
                return None
            self.warned[preset] = q["resets"]
            self.save()
        return q


def claude_quota(info: dict) -> tuple[float, float, str] | None:
    """(used 0..1, resets at, label) for the fullest window of a Claude Code rate_limit_event."""
    names = {"five_hour": "5-hour limit", "seven_day": "weekly limit", "seven_day_opus": "weekly Opus limit",
             "seven_day_sonnet": "weekly Sonnet limit"}
    wins = [(w.get("utilization"), w.get("resetsAt"), names.get(k, k.replace("_", " ") + " limit"))
            for k, w in (info.get("unifiedWindows") or {}).items() if isinstance(w, dict)]
    if not wins:
        t = str(info.get("rateLimitType") or "usage")
        wins = [(info.get("utilization"), info.get("resetsAt"), names.get(t, t.replace("_", " ") + " limit"))]
    wins = [(float(u), float(r or 0), n) for u, r, n in wins if isinstance(u, (int, float))]
    return max(wins) if wins else None


def openrouter_quota(key: str, timeout: float = 8) -> tuple[float, float, str] | None:
    """OpenRouter counts the free requests of the day; asking is free."""
    try:
        with cp._request("https://openrouter.ai/api/v1/key", key, None, timeout) as r:
            d = (json.loads(r.read()).get("data") or {}).get("free_model_daily_requests") or {}
        used, limit = float(d["used"]), float(d["limit"])
    except (cp.ApiError, OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    return (used / limit, next_utc(0, time.time()), f"{limit:.0f} free requests a day") if limit > 0 else None


def candidates(role: str, order: list[str] | None = None) -> list[dict]:
    """Every free model that can do this role, best first: {id, preset, model, name, color, label, kind}.
    `order` (from Settings) goes first. Only strong models plan; any free model may code."""
    pool: dict[str, dict] = {}
    for preset in cp.FREE_PRESETS:
        p = cp.PRESETS[preset]
        for m in cp.FREE_MODELS[preset]:
            if role == "planner" and m["role"] != "planner":
                continue
            cid = f"{preset}/{m['id']}"
            short = m["id"].split("/")[-1].replace(":free", "")
            pool[cid] = {"id": cid, "preset": preset, "model": m["id"], "name": p["name"], "color": p["color"],
                         "label": f"{short} · {p['label'].split(' (')[0]}", "note": m.get("note", ""), "grade": m["role"],
                         "kind": "opencode" if role == "planner" and preset == "zen" else "cloud"}
    base = PLANNER_ORDER if role == "planner" else CODER_ORDER
    rest = sorted((c for c in pool if c not in base), key=lambda c: pool[c]["grade"] != role)
    return [pool[c] for c in dict.fromkeys([*(order or []), *base, *rest]) if c in pool]


# ----------------------------------------------------------------- handover file
NOTES_ASK = "[Token Orchestrator] Your free credits are nearly used up"   # how the request for handover notes starts


def without_notes(events: list[dict]) -> list[dict]:
    """The log without the turn that only wrote handover notes: those have their own section."""
    out, skip = [], False
    for e in events:
        if e["type"] == "claude_turn_start":
            skip = (e.get("text") or "").startswith(NOTES_ASK)
        if not (skip and e["type"].startswith("claude_")):
            out.append(e)
    return out


def clip(t: str, n: int) -> str:
    t = (t or "").strip()
    return t if len(t) <= n else t[:n].rstrip() + f"\n… (cut, {len(t)} characters in all)"


def handover(events: list[dict], *, project: str, who: str, to: str, why: str, plan: str = "", git: str = "",
             notes: str = "", pending: str = "") -> str:
    """The state of the work as markdown, put together from the app's own event log (no model needed, so it also
    works when the old model is already cut off). `notes` is what the old model wrote with its last credits."""
    events = without_notes(events)
    start = max((i for i, e in enumerate(events) if e["type"] == "run_start"), default=0)
    answered = not pending and any(e["type"] == "run_end" and not e.get("stopped") for e in events[start:])
    now_ev = events[start:]
    asks, talk, last_user = [], [], None
    for e in events:
        if e["type"] == "claude_turn_start" and e.get("source") == "user":
            asks.append(e.get("text") or "")
            last_user = len(talk)
            talk.append(["User", e.get("text") or ""])
        elif e["type"] == "claude_result" and (e.get("text") or "").strip() and not e.get("is_error"):
            talk.append(["Planner", e["text"]])
    asked = (events[start].get("text") or "") if events and events[start]["type"] == "run_start" else ""
    request = asked or (asks[-1] if asks else "") or pending
    if asked and (not asks or asks[-1] != asked):
        last_user = len(talk)      # the new request has not reached a planner yet: all of the talk came before it

    writes: dict[str, set] = {}
    reads: list[str] = []
    facts: list[str] = []
    said: list[str] = []
    for e in now_ev:
        t = e["type"]
        if t == "file_touch":
            if e.get("op") == "write":
                writes.setdefault(e["path"], set()).add("coder" if e.get("agent") == "local" else "planner")
            elif e.get("op") == "read" and e.get("agent") == "claude" and e["path"] not in reads:
                reads.append(e["path"])
        elif t == "handoff":
            facts.append(f"The plan was handed to the coder (run {e.get('run')}).")
        elif t == "offload_done":
            facts.append(f"Coder run {e.get('run')} ended: {e.get('meaning')} (exit {e.get('code')}).")
        elif t == "offload_check":
            facts.append("Acceptance check " + ("PASSED" if e.get("ok") else "FAILED") + " in the coder run.")
        elif t == "check_done":
            facts.append(f"The app ran the check: {'PASS' if e.get('ok') else 'FAIL'} (exit {e.get('code')})."
                         + ("" if e.get("ok") else "\n  ```\n" + clip(e.get("text") or "", 700) + "\n  ```"))
        elif t == "claude_turn_start":
            said = []
        elif t == "claude_assistant":
            said += [b.get("text") or "" for b in e.get("blocks") or [] if b.get("kind") == "text"]

    out = [f"# Handover: {Path(project).name}",
           f"Written by Token Orchestrator on {time.strftime('%Y-%m-%d %H:%M')}. {who} stopped ({why}); {to} takes over.",
           ("\n## The last request (already answered: wait for the next message)\n" if answered else "\n## The request being worked on\n")
           + (clip(request, 4000) or "(none)")]
    if notes.strip():
        out.append(f"\n## Notes from {who} (written before it stopped)\n" + clip(notes, 5000))
    done = [f"- `{p}` changed by the {' and the '.join(sorted(w))}" for p, w in sorted(writes.items())]
    out.append("\n## Done so far on this request\n" + ("\n".join(done + [f"- {f}" for f in facts[-8:]]) or "- Nothing was changed yet."))
    if reads:
        out.append("\n## Files the planner already read\n" + ", ".join(f"`{r}`" for r in reads[:30]))
    if "".join(said).strip():
        out.append(f"\n## What {who} last said\n" + clip("\n\n".join(s for s in said if s.strip())[-2500:], 2500))
    if plan.strip():
        fresh = "PLAN.md" in writes
        out.append("\n## PLAN.md right now\n" + ("Written for this request." if fresh else
                   "From an EARLIER request: do not hand it off again.") + "\n\n````markdown\n" + clip(plan, 5000 if fresh else 600) + "\n````")
    if git.strip():
        out.append("\n## Uncommitted changes (git)\n```\n" + clip(git, 1800) + "\n```")
    earlier = talk[:last_user] if last_user else []
    if earlier:
        out.append("\n## Earlier in this conversation\n" + "\n".join(f"- **{w}:** " + " ".join(clip(x, 500).split()) for w, x in earlier[-10:]))
    out.append("\n## How to go on\n- Everything above already happened: do not redo it, and do not re-read files unless you need exact lines.\n"
               "- A file listed as changed may be half finished if the work stopped in the middle: check that part first.\n"
               + ("- Use it as background for the next message." if answered else "- Then carry on with the request from where it stopped."))
    return "\n".join(out) + "\n"
