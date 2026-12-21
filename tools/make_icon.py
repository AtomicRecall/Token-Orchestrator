"""Draw assets/icon.ico (the app icon) with the standard library only.
A dark marble tile, a cream arch, and three linked neurons in the graph colours."""
import math
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "assets" / "icon.ico"
NODES = [((0.34, 0.62), (255, 138, 76)), ((0.66, 0.62), (47, 243, 224)), ((0.50, 0.40), (255, 79, 216))]


def px(x, y):
    """Colour (r, g, b, a) at unit coordinates x, y in 0..1."""
    # rounded square tile
    m, rad = 0.04, 0.2
    qx, qy = max(abs(x - .5) - (.5 - m - rad), 0), max(abs(y - .5) - (.5 - m - rad), 0)
    if math.hypot(qx, qy) > rad:
        return (0, 0, 0, 0)
    g = 1 - math.hypot(x - .5, y - .3) * 0.9
    r, gg, b = 28 + 26 * g, 23 + 20 * g, 20 + 16 * g
    # arch: outer and inner outline
    def arch(w, top, bottom, t):
        if y < top + w:
            d = abs(math.hypot(x - .5, y - (top + w)) - w)
        elif y <= bottom:
            d = abs(abs(x - .5) - w)
        else:
            return 9
        return d - t
    for w, a in ((0.3, 1.0), (0.21, 0.55)):
        if arch(w, 0.14, 0.84, 0.014) < 0:
            r, gg, b = r + (243 - r) * a, gg + (236 - gg) * a, b + (226 - b) * a
    # links between neurons
    for (p, _), (q, _) in ((NODES[0], NODES[1]), (NODES[0], NODES[2]), (NODES[1], NODES[2])):
        vx, vy = q[0] - p[0], q[1] - p[1]
        t = max(0, min(1, ((x - p[0]) * vx + (y - p[1]) * vy) / (vx * vx + vy * vy)))
        if math.hypot(x - p[0] - t * vx, y - p[1] - t * vy) < 0.011:
            r, gg, b = r + (230 - r) * .6, gg + (220 - gg) * .6, b + (210 - b) * .6
    # neurons with a glow
    for (cx, cy), col in NODES:
        d = math.hypot(x - cx, y - cy)
        glow = max(0, 1 - d / 0.17) ** 2 * 0.7
        r, gg, b = r + (col[0] - r) * glow, gg + (col[1] - gg) * glow, b + (col[2] - b) * glow
        if d < 0.07:
            k = 0.35 * max(0, 1 - d / 0.07)
            r, gg, b = col[0] + (255 - col[0]) * k, col[1] + (255 - col[1]) * k, col[2] + (255 - col[2]) * k
    return (min(255, r), min(255, gg), min(255, b), 255)


def render(size, ss=3):
    rows = []
    for j in range(size):
        row = bytearray([0])
        for i in range(size):
            acc = [0, 0, 0, 0]
            for sj in range(ss):
                for si in range(ss):
                    c = px((i + (si + .5) / ss) / size, (j + (sj + .5) / ss) / size)
                    acc[0] += c[0] * c[3]; acc[1] += c[1] * c[3]; acc[2] += c[2] * c[3]; acc[3] += c[3]
            a = acc[3]
            row += bytes([int(acc[0] / a) if a else 0, int(acc[1] / a) if a else 0, int(acc[2] / a) if a else 0, a // (ss * ss)])
        rows.append(bytes(row))
    raw = b"".join(rows)
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def main():
    sizes = [256, 64, 48, 32, 16]
    pngs = [render(s) for s in sizes]
    head = struct.pack("<HHH", 0, 1, len(sizes))
    off = 6 + 16 * len(sizes)
    dirs = b""
    for s, p in zip(sizes, pngs):
        dirs += struct.pack("<BBBBHHII", s % 256, s % 256, 0, 0, 1, 32, len(p), off)
        off += len(p)
    OUT.parent.mkdir(exist_ok=True)
    OUT.write_bytes(head + dirs + b"".join(pngs))
    (OUT.parent / "icon.png").write_bytes(pngs[0])
    print("wrote", OUT)


if __name__ == "__main__":
    main()
