"""Projects that are not git repos: change tracking still works."""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import cloud_planner as cp
import server


class NoGit(unittest.TestCase):
    def test_changes_are_seen(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "a.py").write_text("x = 1\n")
            (root / "b.py").write_text("x = 1\n")
            (root / "PLAN.log.md").write_text("log")
            self.assertFalse(server.is_git(d))
            before = server.git_changed(d)
            self.assertEqual(set(before), {"a.py", "b.py"})
            self.assertEqual(server.code_changed(before, server.git_changed(d)), [])
            (root / "a.py").write_text("x = 1\ny = 2\n")
            (root / "b.py").unlink()
            (root / "c.py").write_text("z = 3\n")
            self.assertEqual(server.code_changed(before, server.git_changed(d)), ["a.py", "b.py", "c.py"])

    def test_status_does_not_ask_for_git(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertNotIn("git", server.project_status(d)[1])


if __name__ == "__main__":
    unittest.main()
