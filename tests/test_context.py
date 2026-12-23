"""Run:  python -m unittest discover tests      (no network, no model, nothing outside a temp folder)"""
import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import context_budget as cb
import uploads


def call(i, name="read_file", args="{}"):
    return {"role": "assistant", "content": None,
            "tool_calls": [{"id": str(i), "type": "function", "function": {"name": name, "arguments": args}}]}


def result(i, n=16000):
    return {"role": "tool", "tool_call_id": str(i), "content": "z" * n}


class History(unittest.TestCase):
    def test_request_is_never_dropped(self):
        for steps, par in ((3, 1), (3, 4), (6, 8)):
            for tight, limit in ((False, 160_000), (True, 60_000)):
                h = [{"role": "user", "content": "old " * 9000}, {"role": "assistant", "content": "a"},
                     {"role": "user", "content": "CURRENT"}]
                for s in range(steps):
                    a = call(0)
                    a["tool_calls"] = [{**a["tool_calls"][0], "id": f"{s}-{j}"} for j in range(par)]
                    h += [a] + [result(f"{s}-{j}") for j in range(par)]
                out, _ = cb.build_history(h, 2, tight=tight, limit=limit)
                self.assertIn("CURRENT", [m.get("content") for m in out])
                self.assertLessEqual(cb._size(out), limit)
                asked = {c["id"] for m in out for c in m.get("tool_calls") or []}
                self.assertEqual(asked, {m["tool_call_id"] for m in out if m["role"] == "tool"})

    def test_request_survives_app_messages(self):
        h = [{"role": "user", "content": "old"}, {"role": "assistant", "content": "a" * 170_000},
             {"role": "user", "content": "CURRENT"}, call(1), result(1), {"role": "assistant", "content": "HANDOFF: offload"},
             {"role": "user", "content": cb.APP + " offload finished"}]
        out, info = cb.build_history(h, 6)
        self.assertEqual([m["content"] for m in out], ["CURRENT", "HANDOFF: offload", cb.APP + " offload finished"])
        self.assertEqual(info["dropped"], 2)

    def test_written_contents_shrink_and_stored_history_stays(self):
        big = json.dumps({"path": "a.py", "content": "y" * 20000})
        h = [{"role": "user", "content": "go"}]
        for i in range(5):
            h += [call(i, "write_file", big), result(i, 5)]
        before = copy.deepcopy(h)
        out, info = cb.build_history(h, 0)
        self.assertEqual(h, before)
        first = json.loads(out[1]["tool_calls"][0]["function"]["arguments"])
        self.assertEqual(first["path"], "a.py")
        self.assertLess(len(first["content"]), 200)
        self.assertEqual(out[-2]["tool_calls"][0]["function"]["arguments"], big)
        self.assertGreater(info["saved_chars"], 39_000)

    def test_app_message_of_earlier_turn_keeps_its_update(self):
        upd, _ = cb.delta({"STATE.md": "a"}, {"STATE.md": "b"})
        h = [{"role": "user", "content": "q"}, {"role": "user", "content": cb.APP + " done\nline2\n" + "log\n" * 900 + upd},
             {"role": "assistant", "content": "ok"}, {"role": "user", "content": "next"}]
        out, _ = cb.build_history(h, 3)
        self.assertLess(len(out[1]["content"]), 900)
        self.assertIn(cb.UPDATE_HEAD, out[1]["content"])


class Briefing(unittest.TestCase):
    def test_delta(self):
        old = {"STATE.md": "\n".join(f"line {i}" for i in range(50)) + "\nCurrent task: x", "git state": "a"}
        self.assertEqual(cb.delta(old, dict(old)), ("", []))
        new = {**old, "STATE.md": old["STATE.md"].replace("Current task: x", "Current task: none.")}
        text, items = cb.delta(old, new)
        self.assertIn("-Current task: x\n+Current task: none.", text)
        self.assertNotIn("line 7", text)
        self.assertEqual([i["name"] for i in items], ["STATE.md"])
        self.assertEqual(cb.UPDATE_RE.sub("", "hello" + text), "hello")

    def test_trim_log(self):
        t = "# Brain\n## Rules\n- r\n## Recent changes\n(note)\n" + "\n".join(f"- e{i}" for i in range(50)) + "\n## End\nx"
        out = cb.trim_log(t, 20)
        self.assertIn("- e49", out); self.assertIn("- e0\n", out); self.assertIn("## End\nx", out); self.assertNotIn("- e20\n", out)
        self.assertEqual(out.count("- e"), 20)
        self.assertEqual(cb.trim_log("a\nb"), "a\nb")

    def test_reset_rule(self):
        self.assertFalse(cb.reset_due("claude", 90_000, 60, True))
        self.assertTrue(cb.reset_due("claude", 90_000, 4000, True))
        self.assertTrue(cb.reset_due("claude", 120_000, 60, True))
        self.assertFalse(cb.reset_due("claude", 120_000, 4000, False))
        self.assertTrue(cb.reset_due("opencode", 90_000, 0, True))
        self.assertFalse(cb.reset_due("opencode", 90_000, 0, True, {"auto": False}))


    def test_answered_question_is_finished_once_the_cache_is_gone(self):
        c = {**cb.fresh_ctx(), "answered": True}
        self.assertFalse(cb.is_finished(c, 60))
        self.assertTrue(cb.is_finished(c, cb.CACHE_TTL_S + 1))
        self.assertFalse(cb.is_finished(cb.fresh_ctx(), cb.CACHE_TTL_S + 1))
        self.assertTrue(cb.is_finished({**cb.fresh_ctx(), "finished": True}, 0))


    def test_notify_once_between_tasks(self):
        c = {**cb.fresh_ctx(), "ctx": 130_000, "finished": True}
        self.assertTrue(cb.notify_due(c))
        self.assertFalse(cb.notify_due({**c, "ctx": 100_000}))
        self.assertFalse(cb.notify_due({**c, "finished": False}))
        self.assertFalse(cb.notify_due({**c, "notified": True}))
        self.assertFalse(cb.notify_due(c, {"notify": 0}))


class Attachments(unittest.TestCase):
    def setUp(self):
        self.st = uploads.Store(Path(tempfile.mkdtemp()))
        self.f = self.st.resolve([self.st.save("a.txt", "text/plain", b"hello world")["id"]])

    def test_shown_for_the_whole_request_only(self):
        h = [{"role": "user", "content": uploads.cloud_content("hi", self.f)}]
        self.assertIn("hello world", str(uploads.expand_history(self.st, h)))
        h += [{"role": "assistant", "content": "ok"}, {"role": "user", "content": cb.APP + " go on"}]
        self.assertIn("hello world", str(uploads.expand_history(self.st, h)))
        h += [{"role": "assistant", "content": "ok"}, {"role": "user", "content": "next"}]
        out = str(uploads.expand_history(self.st, h))
        self.assertNotIn("hello world", out)
        self.assertIn("shown in an earlier turn", out)
        self.assertNotIn("_name", out)

    def test_history_of_older_versions(self):
        h = [{"role": "user", "content": [{"type": "text", "text": "q"}, {"type": "text", "text": uploads.OLD_INLINE + "b.txt =====\nBODY"}]}]
        self.assertIn("BODY", str(uploads.expand_history(self.st, h)))
        out = str(uploads.expand_history(self.st, h + [{"role": "user", "content": "next"}]))
        self.assertNotIn("BODY", out)
        self.assertIn("b.txt was shown", out)


class Account(unittest.TestCase):
    R = cb.price("claude-opus-5-5")

    def test_warm_restart_costs_first_then_pays_back(self):
        ctx = {**cb.fresh_ctx(), "ctx": 120_000, "before": 120_000, "last_t": 1000}
        s = [{"new": 0, "read": 17_000, "write": 26_000, "write_x": 2}]
        a = cb.account(ctx, kind="claude", steps=s, now=1100, msg_tokens=100, update_tokens=0, rates=self.R)
        self.assertEqual(ctx["carry"], 77_100)
        self.assertLess(a["fresh"]["usd"], 0)
        s = [{"new": 0, "read": 43_000, "write": 500, "write_x": 2}] * 20
        a = cb.account(ctx, kind="claude", steps=s, now=1200, msg_tokens=100, update_tokens=0, rates=self.R)
        self.assertAlmostEqual(a["fresh"]["usd"], 77_100 * 20 * .2 / 1e6)

    def test_cold_restart_saves_at_once(self):
        ctx = {**cb.fresh_ctx(), "ctx": 120_000, "before": 120_000, "last_t": 1000}
        s = [{"new": 0, "read": 17_000, "write": 26_000, "write_x": 2}]
        a = cb.account(ctx, kind="claude", steps=s, now=9000, msg_tokens=0, update_tokens=0, rates=self.R)
        self.assertAlmostEqual(a["fresh"]["usd"], 77_000 * 8 / 1e6)

    def test_lean_start(self):
        ctx = {**cb.fresh_ctx(), "lean": 11_000}
        a = cb.account(ctx, kind="claude", steps=[{"new": 0, "read": 5_000, "write": 20_000}, {"new": 0, "read": 25_000, "write": 5_000}],
                       now=1, msg_tokens=0, update_tokens=0, rates=self.R)
        self.assertEqual(a["lean"]["tokens"], 22_000)
        self.assertAlmostEqual(a["lean"]["usd"], (22_000 * .2 + 11_000 * 7.8) / 1e6)
        self.assertEqual((ctx["start"], ctx["start_write"], ctx["excess"]), (25_000, 20_000, 5_000))

    def test_lean_after_a_big_start_is_not_counted_twice(self):
        ctx = {**cb.fresh_ctx(), "ctx": 76_000, "before": 76_000, "last_t": 1, "lean": 11_000, "lean_was": 0}
        cb.account(ctx, kind="claude", steps=[{"new": 0, "read": 5_000, "write": 25_000}], now=2, msg_tokens=0, update_tokens=0, rates=self.R)
        self.assertEqual(30_000 + ctx["carry"] + ctx["lean"], 76_000)

    def test_claude_rule(self):
        c = {**cb.fresh_ctx(), "ctx": 80_000, "finished": True, "start": 32_000, "start_write": 20_000, "excess": 1_000_000}
        self.assertFalse(cb.claude_due(c, 60, {}, self.R))
        self.assertTrue(cb.claude_due(c, 4000, {}, self.R))
        self.assertFalse(cb.claude_due({**c, "ctx": 40_000}, 4000, {}, self.R))
        c["excess"] = 1_100_000            # 28k tokens at 7.8 = 0.2184 $ = 1.092M tokens at 0.2
        self.assertTrue(cb.claude_due(c, 60, {}, self.R))
        self.assertFalse(cb.claude_due(c, 60, {"auto": False}, self.R))
        self.assertFalse(cb.claude_due({**c, "finished": False}, 4000, {}, self.R))
        self.assertFalse(cb.claude_due(c, 60, {"claude": 90_000}, self.R))         # own limits win
        self.assertTrue(cb.claude_due({**cb.fresh_ctx(), "ctx": 100_000, "finished": True}, 60, {}, self.R))   # from before: fixed limits

    def test_claude_tools(self):
        self.assertEqual(cb.claude_tools(["Read", "LS", "Bash(git status:*)", "Bash(git log:*)", "Edit(./**)"]), (["Read", "Bash", "Edit"], False))
        self.assertEqual(cb.claude_tools(["Read", "mcp__x__y"]), (["Read"], True))

    def test_step_not_needed(self):
        s = cb.step_saved(100_000, out=200, new=300, rates=cb.price("claude-sonnet-5-6"))
        self.assertAlmostEqual(s["usd"], (100_000 * .1 + 200 * 10 + 300 * 4) / 1e6)
        led = cb.Ledger(Path(tempfile.mkdtemp()) / "s.jsonl")
        led.add({"t": 1, "thread": 1, "req": 1, "tokens": 10, "full": 1, "usd": .5, "parts": {}})
        led.credit("state", s, thread=1, req=1, usd=0)
        t = cb.Ledger(led.path).summary(1)["thread"]
        self.assertEqual((t["turns"], t["now"]["tokens"], t["old"]["tokens"]), (1, 10, 100_310))

    def test_old_way_is_capped(self):
        ctx = {**cb.fresh_ctx(), "carry": 900_000}
        cb.account(ctx, kind="claude", steps=[{"new": 0, "read": 60_000, "write": 0}], now=1, msg_tokens=0, update_tokens=0, rates=self.R)
        self.assertEqual(ctx["carry"], 100_000)

    def test_nothing_changed_nothing_claimed(self):
        a = cb.account(cb.fresh_ctx(), kind="claude", steps=[{"new": 2, "read": 100, "write": 5}], now=1, msg_tokens=1, update_tokens=0, rates=self.R)
        self.assertTrue(all(v == 0 for p in a.values() for v in p.values()))

    def test_prices(self):
        self.assertEqual(cb.price("claude-opus-5-5[1m]")[2], .2)
        self.assertIsNone(cb.price("deepseek"))


if __name__ == "__main__":
    unittest.main()
