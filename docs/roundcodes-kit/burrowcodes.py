"""Burrow custom symbologies: Warren (Truchet 2D), Furrow (4-state linear), Dome (arc).
Each symbol has: encode -> bits, draw -> list of primitives (vector, used for SVG and raster), decode(gray image) -> id."""
import math
import numpy as np
import cv2

# ---------- Reed-Solomon over GF(2^m) ----------
class GF:
    def __init__(self, m, prim):
        self.m, self.q = m, (1 << m)
        self.exp = [0] * (2 * self.q)
        self.log = [0] * self.q
        x = 1
        for i in range(self.q - 1):
            self.exp[i] = x
            self.log[x] = i
            x <<= 1
            if x & self.q:
                x ^= prim
        for i in range(self.q - 1, 2 * self.q):
            self.exp[i] = self.exp[i - (self.q - 1)]

    def mul(self, a, b):
        return 0 if a == 0 or b == 0 else self.exp[self.log[a] + self.log[b]]

    def div(self, a, b):
        return 0 if a == 0 else self.exp[(self.log[a] - self.log[b]) % (self.q - 1)]

    def pow(self, a, n):
        return 0 if a == 0 else self.exp[(self.log[a] * n) % (self.q - 1)]

    def inv(self, a):
        return self.exp[(self.q - 1 - self.log[a]) % (self.q - 1)]


GF16 = GF(4, 0x13)
GF256 = GF(8, 0x11D)


def rs_gen(gf, nsym):
    g = [1]
    for i in range(nsym):
        r = [0] * (len(g) + 1)
        for j, c in enumerate(g):
            r[j] ^= c
            r[j + 1] ^= gf.mul(c, gf.exp[i])
        g = r
    return g  # highest degree first


def rs_encode(gf, data, nsym):
    g = rs_gen(gf, nsym)
    buf = list(data) + [0] * nsym
    for i in range(len(data)):
        c = buf[i]
        if c:
            for j in range(1, len(g)):
                buf[i + j] ^= gf.mul(g[j], c)
    return list(data) + buf[len(data):]


def rs_decode(gf, msg, nsym):
    """Returns (data, n_errors) or None. Berlekamp-Massey + Chien + Forney."""
    msg = list(msg)
    n = len(msg)

    def ev(poly, x):
        y = 0
        for c in poly:
            y = gf.mul(y, x) ^ c
        return y

    synd = [ev(msg, gf.exp[i]) for i in range(nsym)]
    if not any(synd):
        return msg[:n - nsym], 0
    # BM, polys lowest degree first
    C, B = [1], [1]
    L, m, b = 0, 1, 1
    for i in range(nsym):
        d = synd[i]
        for j in range(1, L + 1):
            if j < len(C):
                d ^= gf.mul(C[j], synd[i - j])
        if d == 0:
            m += 1
            continue
        T = C[:]
        coef = gf.div(d, b)
        shifted = [0] * m + [gf.mul(coef, c) for c in B]
        C = [(C[k] if k < len(C) else 0) ^ (shifted[k] if k < len(shifted) else 0)
             for k in range(max(len(C), len(shifted)))]
        if 2 * L <= i:
            L, B, b, m = i + 1 - L, T, d, 1
        else:
            m += 1
    if L * 2 > nsym:
        return None
    # Chien: position p (from the end) is an error if C(alpha^-p)==0
    errs = []
    for p in range(n):
        x_inv = gf.exp[(gf.q - 1 - p) % (gf.q - 1)]
        y = 0
        for k, c in enumerate(C):
            y ^= gf.mul(c, gf.pow(x_inv, k))
        if y == 0:
            errs.append(p)
    if len(errs) != L:
        return None
    # Forney
    omega = [0] * nsym
    for i in range(nsym):
        for j, c in enumerate(C):
            if i + j < nsym:
                omega[i + j] ^= gf.mul(synd[i], c)
    for p in errs:
        X = gf.exp[p % (gf.q - 1)]
        X_inv = gf.inv(X)
        num = 0
        for k, c in enumerate(omega):
            num ^= gf.mul(c, gf.pow(X_inv, k))
        den = 0
        for k in range(1, len(C), 2):
            den ^= gf.mul(C[k], gf.pow(X_inv, k - 1))
        if den == 0:
            return None
        msg[n - 1 - p] ^= gf.mul(X, gf.div(num, den))
    if any(ev(msg, gf.exp[i]) for i in range(nsym)):
        return None
    return msg[:n - nsym], L


# ---------- payload packing ----------
def lfsr_mask(n, seed=0xB0A7):
    s, out = seed, []
    for _ in range(n):
        bit = ((s >> 0) ^ (s >> 2) ^ (s >> 3) ^ (s >> 5)) & 1
        s = (s >> 1) | (bit << 15)
        out.append(bit)
    return out


def nibbles_to_bits(nibs):
    return [(v >> (3 - i)) & 1 for v in nibs for i in range(4)]


def bits_to_nibbles(bits):
    return [sum(b << (3 - i) for i, b in enumerate(bits[k:k + 4])) for k in range(0, len(bits) - len(bits) % 4, 4)]


def bytes_to_bits(bs):
    return [(v >> (7 - i)) & 1 for v in bs for i in range(8)]


def bits_to_bytes(bits):
    return [sum(b << (7 - i) for i, b in enumerate(bits[k:k + 8])) for k in range(0, len(bits) - len(bits) % 8, 8)]


def encode_short(item_id, nsym):
    """16-bit id -> RS(4+nsym,4) over GF16 -> whitened bits."""
    nibs = [(item_id >> s) & 15 for s in (12, 8, 4, 0)]
    bits = nibbles_to_bits(rs_encode(GF16, nibs, nsym))
    return [b ^ m for b, m in zip(bits, lfsr_mask(len(bits)))]


def decode_short(bits, nsym, max_err=None):
    bits = [b ^ m for b, m in zip(bits, lfsr_mask(len(bits)))]
    r = rs_decode(GF16, bits_to_nibbles(bits), nsym)
    if r is None:
        return None
    d, e = r
    if e > (1 if max_err is None else max_err):
        return None
    v = (d[0] << 12) | (d[1] << 8) | (d[2] << 4) | d[3]
    return v if v <= 9999 else None


def encode_long(item_id, days, check):
    """id16, purchase days since 2000-01-01 (16b), serial check (16b) -> RS(12,6) GF256 -> 96 bits."""
    data = [item_id >> 8, item_id & 255, days >> 8, days & 255, check >> 8, check & 255]
    bits = bytes_to_bits(rs_encode(GF256, data, 6))
    return [b ^ m for b, m in zip(bits, lfsr_mask(len(bits)))]


def decode_long(bits):
    bits = [b ^ m for b, m in zip(bits, lfsr_mask(len(bits)))]
    r = rs_decode(GF256, bits_to_bytes(bits), 6)
    if r is None:
        return None
    d, e = r
    v = (d[0] << 8) | d[1]
    if v > 9999:
        return None
    return v, (d[2] << 8) | d[3], (d[4] << 8) | d[5]


# ---------- Warren: Truchet tile code ----------
WARREN_STROKE = 0.36
WARREN_FRAME = 0.5


def warren_bits(item_id, n=6, days=0, check=0):
    if n == 6:
        return encode_short(item_id, 5)
    if n == 10:
        b = encode_long(item_id, days, check)
        return b + lfsr_mask(4, 0x5A5A)
    raise ValueError(n)


def warren_svg(bits, n, cell=10.0):
    """returns (size, inner svg) in user units with cell units."""
    f = WARREN_FRAME * cell
    s = cell
    size = n * cell + 2 * f
    d = []
    for y in range(n):
        for x in range(n):
            X, Y = f + x * s, f + y * s
            r = s / 2
            if bits[y * n + x] == 0:
                d.append(f"M{X+r:g} {Y:g}A{r:g} {r:g} 0 0 1 {X:g} {Y+r:g}")
                d.append(f"M{X+s:g} {Y+r:g}A{r:g} {r:g} 0 0 0 {X+r:g} {Y+s:g}")
            else:
                d.append(f"M{X+r:g} {Y:g}A{r:g} {r:g} 0 0 0 {X+s:g} {Y+r:g}")
                d.append(f"M{X:g} {Y+r:g}A{r:g} {r:g} 0 0 1 {X+r:g} {Y+s:g}")
    w = WARREN_STROKE * cell
    frame = f"M0 0H{size:g}V{size:g}H0ZM{f:g} {f:g}V{size-f:g}H{size-f:g}V{f:g}Z"
    inner = (f'<path d="{frame}" fill="#000" fill-rule="evenodd"></path>'
             f'<path d="{"".join(d)}" fill="none" stroke="#000" stroke-width="{w:g}"></path>')
    return size, inner


def warren_raster(bits, n, dots_per_cell, ss=8):
    c = dots_per_cell * ss
    f = int(round(WARREN_FRAME * c))
    size = n * c + 2 * f
    img = np.zeros((size, size), np.uint8)
    img[:] = 255
    cv2.rectangle(img, (0, 0), (size - 1, size - 1), 0, -1)
    cv2.rectangle(img, (f, f), (size - f - 1, size - f - 1), 255, -1)
    t = max(1, int(round(WARREN_STROKE * c)))
    r = c // 2
    for y in range(n):
        for x in range(n):
            X, Y = f + x * c, f + y * c
            if bits[y * n + x] == 0:
                cv2.ellipse(img, (X, Y), (r, r), 0, 0, 90, 0, t)
                cv2.ellipse(img, (X + c, Y + c), (r, r), 0, 180, 270, 0, t)
            else:
                cv2.ellipse(img, (X + c, Y), (r, r), 0, 90, 180, 0, t)
                cv2.ellipse(img, (X, Y + c), (r, r), 0, 270, 360, 0, t)
    small = cv2.resize(img, (size // ss, size // ss), interpolation=cv2.INTER_AREA)
    return (small > 127).astype(np.uint8) * 255


def _order_quad(q):
    q = q.reshape(4, 2).astype(np.float32)
    c = q.mean(0)
    a = np.arctan2(q[:, 1] - c[1], q[:, 0] - c[0])
    return q[np.argsort(a)]


def _binarize(gray):
    b = max(15, (min(gray.shape) // 12) | 1)
    g = cv2.GaussianBlur(gray, (0, 0), 1.0)
    th = cv2.adaptiveThreshold(g, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, b, 12)
    return cv2.morphologyEx(th, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))


def warren_decode(gray, n=6):
    th = _binarize(gray)
    cnts, _ = cv2.findContours(th, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
    cnts = sorted(cnts, key=cv2.contourArea, reverse=True)[:12]
    px = 20
    side = (n + 2 * WARREN_FRAME) * px
    dst = np.float32([[0, 0], [side, 0], [side, side], [0, side]])
    for c in cnts:
        if cv2.contourArea(c) < 400:
            continue
        peri = cv2.arcLength(c, True)
        ap = cv2.approxPolyDP(c, 0.04 * peri, True)
        if len(ap) != 4 or not cv2.isContourConvex(ap):
            continue
        q = _order_quad(ap)
        q = cv2.cornerSubPix(gray, q.copy(), (3, 3), (-1, -1),
                             (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 0.05))
        for rot in range(4):
            H = cv2.getPerspectiveTransform(np.roll(q, rot, axis=0), dst)
            w = cv2.warpPerspective(gray, H, (int(side), int(side)), flags=cv2.INTER_LINEAR).astype(np.float32)
            bits = []
            o = WARREN_FRAME * px
            k = 0.5 * math.sqrt(0.5) * px
            for y in range(n):
                for x in range(n):
                    X, Y = o + x * px, o + y * px
                    def s(u, v):
                        return w[int(round(v)) - 2:int(round(v)) + 3, int(round(u)) - 2:int(round(u)) + 3].mean()
                    a = s(X + k, Y + k) + s(X + px - k, Y + px - k)
                    b = s(X + px - k, Y + k) + s(X + k, Y + px - k)
                    bits.append(0 if a < b else 1)
            if n == 6:
                v = decode_short(bits, 5)
                if v is not None:
                    return v
            else:
                v = decode_long(bits[:96])
                if v is not None:
                    return v
    return None


# ---------- Furrow: 4-state linear code ----------
FURROW_BARS = 16  # 32 bits = RS(8,4) GF16


def furrow_states(item_id):
    bits = encode_short(item_id, 4)
    return [(bits[i] << 1) | bits[i + 1] for i in range(0, 32, 2)]


def furrow_geom(states):
    """bars as (x, y0, y1) in units: bar w=1, pitch=2, height 0..9; tracker 3..6."""
    seq = [3, 3] + list(states) + [3]
    bars = []
    for i, s in enumerate(seq):
        y0 = 0 if s & 2 else 3
        y1 = 9 if s & 1 else 6
        bars.append((i * 2, y0, y1))
    return bars, (len(seq) * 2 - 1, 9)


def furrow_svg(states):
    bars, (w, h) = furrow_geom(states)
    d = "".join(f"M{x} {a}H{x+1}V{b}H{x}Z" for x, a, b in bars)
    return (w, h), f'<path d="{d}" fill="#000"></path>'


def furrow_raster(states, dots_per_unit):
    bars, (w, h) = furrow_geom(states)
    u = dots_per_unit
    img = np.full((h * u, w * u), 255, np.uint8)
    for x, a, b in bars:
        img[a * u:b * u, x * u:(x + 1) * u] = 0
    return img


def _furrow_read(gray, box):
    W, H = 37 * 8, 9 * 8
    for rot in range(4):
        q = np.roll(box, rot, axis=0)
        if np.linalg.norm(q[1] - q[0]) < np.linalg.norm(q[2] - q[1]):
            continue
        M = cv2.getPerspectiveTransform(q, np.float32([[0, 0], [W, 0], [W, H], [0, H]]))
        w = cv2.warpPerspective(gray, M, (W, H), flags=cv2.INTER_LINEAR)
        t, _ = cv2.threshold(w, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        bw = (w < t).astype(np.uint8)
        col = bw[int(H * 0.42):int(H * 0.58), :].mean(0) > 0.5
        runs, inr, st = [], False, 0
        for i, v in enumerate(list(col) + [False]):
            if v and not inr:
                inr, st = True, i
            elif not v and inr:
                inr = False
                runs.append((st + i - 1) / 2)
        if len(runs) != 19:
            continue
        bits = []
        for x in runs[2:18]:
            xi = int(round(x))
            top = bw[int(H * 0.05):int(H * 0.25), max(0, xi - 1):xi + 2].mean() > 0.5
            bot = bw[int(H * 0.75):int(H * 0.95), max(0, xi - 1):xi + 2].mean() > 0.5
            bits += [int(top), int(bot)]
        v = decode_short(bits, 4)
        if v is not None:
            return v
    return None


def furrow_decode(gray):
    th = _binarize(gray)
    for k in (5, 9, 15, 23, 35):
        cl = cv2.morphologyEx(th, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (k, k)))
        cnts, _ = cv2.findContours(cl, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for c in sorted(cnts, key=cv2.contourArea, reverse=True)[:8]:
            if cv2.contourArea(c) < 200:
                continue
            rect = cv2.minAreaRect(c)
            rw, rh = rect[1]
            if min(rw, rh) < 8 or not 2.6 < max(rw, rh) / min(rw, rh) < 6.5:
                continue
            v = _furrow_read(gray, _order_quad(cv2.boxPoints(rect)))
            if v is not None:
                return v
    return None


# ---------- Dome: arc code echoing the Burrow mark ----------
DOME_RINGS = [(0.66, 0.87, 16), (0.45, 0.66, 12), (0.24, 0.45, 8)]  # band r0,r1,count
DOME_BLOCK = 0.04  # half thickness; bit picks inner or outer lane of the band
DOME_BASE = 0.12


def dome_bits(item_id):
    return encode_short(item_id, 5)


def _seg_iter(bits):
    i = 0
    for r0, r1, n in DOME_RINGS:
        for k in range(n):
            yield r0, r1, k, n, bits[i]
            i += 1


def dome_svg(bits, R=50.0):
    """Width 2R, height R*(1+DOME_BASE). Origin top-left. Base line at y=R..R*(1+base)."""
    cx, cy = R, R
    p = []
    # outer arch + base bar as one shape
    o, i = R, R * 0.90
    b = R * DOME_BASE
    p.append(f"M0 {cy:g}A{o:g} {o:g} 0 0 1 {2*R:g} {cy:g}V{cy+b:g}H0Z"
             f"M{cx+i:g} {cy:g}A{i:g} {i:g} 0 0 0 {cx-i:g} {cy:g}Z")
    # hub
    h = R * 0.18
    p.append(f"M{cx-h:g} {cy:g}A{h:g} {h:g} 0 0 1 {cx+h:g} {cy:g}Z")
    for r0, r1, k, n, b_ in _seg_iter(bits):
        gap = 0.03 / ((r0 + r1) / 2)
        a0 = math.pi * (k / n) + gap
        a1 = math.pi * ((k + 1) / n) - gap
        rc = r0 + (0.155 if b_ else 0.055)
        r0, r1 = rc - DOME_BLOCK, rc + DOME_BLOCK
        pts = [(r1, a0), (r1, a1), (r0, a1), (r0, a0)]
        xy = [(cx - R * r * math.cos(a), cy - R * r * math.sin(a)) for r, a in pts]
        p.append(f"M{xy[0][0]:.2f} {xy[0][1]:.2f}A{R*r1:.2f} {R*r1:.2f} 0 0 1 {xy[1][0]:.2f} {xy[1][1]:.2f}"
                 f"L{xy[2][0]:.2f} {xy[2][1]:.2f}A{R*r0:.2f} {R*r0:.2f} 0 0 0 {xy[3][0]:.2f} {xy[3][1]:.2f}Z")
    return (2 * R, R * (1 + DOME_BASE)), f'<path d="{"".join(p)}" fill="#000" fill-rule="evenodd"></path>'


def dome_raster(bits, R_dots, ss=8):
    R = R_dots * ss
    w, h = 2 * R, int(R * (1 + DOME_BASE))
    img = np.full((h, w), 255, np.uint8)
    cx, cy = R, R
    cv2.ellipse(img, (cx, cy), (R, R), 0, 180, 360, 0, -1)
    cv2.ellipse(img, (cx, cy), (int(R * .9), int(R * .9)), 0, 180, 360, 255, -1)
    img[cy:h, :] = 0
    cv2.ellipse(img, (cx, cy), (int(R * .18), int(R * .18)), 0, 180, 360, 0, -1)
    for r0, r1, k, n, b_ in _seg_iter(bits):
        gap = 0.03 / ((r0 + r1) / 2)
        a0, a1 = math.pi * (k / n) + gap, math.pi * ((k + 1) / n) - gap
        rc = r0 + (0.155 if b_ else 0.055)
        r0, r1 = rc - DOME_BLOCK, rc + DOME_BLOCK
        ts = np.linspace(a0, a1, 24)
        outer = [(cx - R * r1 * math.cos(t), cy - R * r1 * math.sin(t)) for t in ts]
        inner = [(cx - R * r0 * math.cos(t), cy - R * r0 * math.sin(t)) for t in ts[::-1]]
        cv2.fillPoly(img, [np.int32(outer + inner)], 0)
    small = cv2.resize(img, (w // ss, h // ss), interpolation=cv2.INTER_AREA)
    return (small > 127).astype(np.uint8) * 255


def _dome_model(R=100):
    ts = np.linspace(0, math.pi, 90)
    arc = [(R - R * math.cos(t), R - R * math.sin(t)) for t in ts]
    b = R * (1 + DOME_BASE)
    base = [(2 * R - 2 * R * s, b) for s in np.linspace(0, 1, 40)]
    return np.float32(arc + [(2 * R, b)] + base + [(0, b)])


def dome_decode(gray):
    th = _binarize(gray)
    cnts, _ = cv2.findContours(th, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
    cnts = sorted(cnts, key=cv2.contourArea, reverse=True)[:8]
    R = 100
    W, Hh = 2 * R, int(R * (1 + DOME_BASE))
    model = _dome_model(R)
    for c in cnts:
        if cv2.contourArea(c) < 400:
            continue
        rect = cv2.minAreaRect(c)
        rw, rh = rect[1]
        if min(rw, rh) < 12 or not 1.3 < max(rw, rh) / min(rw, rh) < 2.6:
            continue
        box = _order_quad(cv2.boxPoints(rect))
        for rot in range(4):
            q = np.roll(box, rot, axis=0)
            if np.linalg.norm(q[1] - q[0]) < np.linalg.norm(q[2] - q[1]):
                continue
            H = cv2.getPerspectiveTransform(np.float32([[0, 0], [W, 0], [W, Hh], [0, Hh]]), q)
            pts = c.reshape(-1, 2).astype(np.float32)
            ok = True
            for _ in range(8):
                pm = cv2.perspectiveTransform(model.reshape(-1, 1, 2), H).reshape(-1, 2)
                d = ((pm[:, None, :] - pts[None, :, :]) ** 2).sum(2)
                near = pts[d.argmin(1)]
                H2, _m = cv2.findHomography(model, near, cv2.RANSAC, 3.0)
                if H2 is None:
                    ok = False
                    break
                H = H2
            if not ok:
                continue
            w = cv2.warpPerspective(gray, np.linalg.inv(H), (W, Hh), flags=cv2.INTER_LINEAR).astype(np.float32)
            bits = []
            def lane(rc, ang):
                x, y = R - rc * R * math.cos(ang), R - rc * R * math.sin(ang)
                x, y = int(round(x)), int(round(y))
                return w[max(0, y - 2):y + 3, max(0, x - 2):x + 3].mean()
            for r0, r1, n in DOME_RINGS:
                for k in range(n):
                    a = math.pi * (k + .5) / n
                    bits.append(1 if lane(r0 + .155, a) < lane(r0 + .055, a) else 0)
            v = decode_short(bits, 5)
            if v is not None:
                return v
    return None
