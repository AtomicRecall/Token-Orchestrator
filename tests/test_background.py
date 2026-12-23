import os
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import background

SHOW = ("import ctypes as c;k=c.WinDLL('kernel32');k.GetCurrentProcess.restype=c.c_void_p;h=c.c_void_p(k.GetCurrentProcess());"
        "a=c.c_size_t();b=c.c_size_t();k.GetProcessAffinityMask(h,c.byref(a),c.byref(b));print(k.GetPriorityClass(h),a.value,b.value)")


class Background(unittest.TestCase):
    def test_pick(self):
        hybrid = [(1, 0b11), (1, 0b1100)] + [(0, 1 << i) for i in range(4, 8)]
        self.assertEqual(background.pick(hybrid), 0b11110000)
        self.assertEqual(background.pick([(0, 3), (0, 12)]), 0)         # one kind of core
        self.assertEqual(background.pick([(1, 3), (0, 4), (0, 8)]), 0)  # too few small ones
        self.assertEqual(background.pick([]), 0)

    @unittest.skipUnless(os.name == "nt", "Windows only")
    def test_programs_it_starts_are_limited_too(self):
        script = "import subprocess,sys;sys.stdout.write(subprocess.check_output([sys.executable,'-c',sys.argv[1]],text=True))"
        def run(quiet):
            p = background.popen(["cmd", "/d", "/c", sys.executable, "-c", script, SHOW], quiet=quiet, stdout=subprocess.PIPE, text=True)
            return [int(x) for x in p.communicate(timeout=60)[0].split()]
        prio, mask, every = run(True)
        self.assertEqual(prio, 0x4000)
        self.assertEqual(mask, background.efficiency_mask() or every)
        prio, mask, every = run(False)
        self.assertEqual(mask, every)


if __name__ == "__main__":
    unittest.main()
