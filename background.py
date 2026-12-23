"""Keeps the coder and the project's checks out of the way of what you are doing (a game, say).

Below-normal priority, and on a CPU with two kinds of cores only the efficiency cores. Windows hands both on to
every program such a process starts, so the coder's own test runs are covered too. The AI model server is not
touched: it does little on the CPU.
"""
from __future__ import annotations

import ctypes
import os
import struct
import subprocess

MIN_CPUS = 4      # with fewer efficiency cores than this a check would crawl: then only the priority is lowered
FLAGS = subprocess.BELOW_NORMAL_PRIORITY_CLASS if os.name == "nt" else 0
_mask: int | None = None


def pick(cores: list[tuple[int, int]]) -> int:
    """(efficiency class, cpu mask) of every core -> mask of all but the fastest kind, 0 = don't pin."""
    top = max((c for c, _ in cores), default=0)
    mask = 0
    for c, m in cores:
        if c < top:
            mask |= m
    return mask if bin(mask).count("1") >= MIN_CPUS else 0


def read_cores() -> list[tuple[int, int]]:
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    size = ctypes.c_ulong(0)
    k.GetLogicalProcessorInformationEx(0, None, ctypes.byref(size))     # 0 = RelationProcessorCore
    buf = ctypes.create_string_buffer(size.value)
    if not k.GetLogicalProcessorInformationEx(0, buf, ctypes.byref(size)):
        return []
    out, at = [], 0
    while at < size.value:
        n = struct.unpack_from("<I", buf, at + 4)[0]
        groups = struct.unpack_from("<H", buf, at + 30)[0]
        mask, group = struct.unpack_from("<QH", buf, at + 32)
        if groups != 1 or group != 0 or not n:
            return []       # more than 64 threads: leave the choice to Windows
        out.append((buf.raw[at + 9], mask))
        at += n
    return out


def efficiency_mask() -> int:
    global _mask
    if _mask is None:
        try:
            _mask = pick(read_cores()) if os.name == "nt" else 0
        except (OSError, AttributeError, struct.error):
            _mask = 0
    return _mask


def popen(cmd, *, quiet: bool = True, creationflags: int = 0, **kw) -> subprocess.Popen:
    """subprocess.Popen, in the background when `quiet`."""
    if not quiet:
        return subprocess.Popen(cmd, creationflags=creationflags, **kw)
    p = subprocess.Popen(cmd, creationflags=creationflags | FLAGS, **kw)
    mask = efficiency_mask()
    if mask:
        # right after the start, before it has had time to start anything itself; a failure only costs the pinning
        k = ctypes.WinDLL("kernel32", use_last_error=True)
        k.SetProcessAffinityMask(ctypes.c_void_p(int(p._handle)), ctypes.c_size_t(mask))
    return p
