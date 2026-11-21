"""Five circular Burrow codes sharing one locator: a solid outer ring plus a keystone tooth at 12 o'clock.
Geometry is unit-radius primitives so the SVG on the canvas and the tested raster come from one source."""
import math
import numpy as np
import cv2
import burrowcodes as bc

KEY_DEG = 10
TAU = 2 * math.pi


def pol(r, t):
    """t radians clockwise from 12 o'clock."""
    return (r * math.sin(t), -r * math.cos(t))


def sector(r0, r1, t0, t1, n=10):
    a = [pol(r1, t0 + (t1 - t0) * i / n) for i in range(n + 1)]
    b = [pol(r0, t1 - (t1 - t0) * i / n) for i in range(n + 1)]
    return ('poly', a + b)


def locator():
    k = math.radians(KEY_DEG)
    return [('ring', .93, 1.0), sector(.80, .94, -k, k, 4)]


# ---- Porthole: polar Truchet tunnels ----
PH_EDGES = [.24, .42, .60, .78]
PH_N = 12


def _ph_uv(j, k, u, v):
    h = PH_EDGES[j + 1] - PH_EDGES[j]
    return PH_EDGES[j] + v * h, (k + u) * TAU / PH_N


def porthole_prims(bits):
    p = locator() + [('disc', .24), ('ring', .76, .80)]
    arcs = {0: [((0, 0), 1, 1), ((1, 1), -1, -1)], 1: [((1, 0), -1, 1), ((0, 1), 1, -1)]}
    for j in range(3):
        for k in range(PH_N):
            for (cu, cv), su, sv in arcs[bits[j * PH_N + k]]:
                pts = []
                for i in range(11):
                    a = math.pi / 2 * i / 10
                    r, t = _ph_uv(j, k, cu + su * .5 * math.cos(a), cv + sv * .5 * math.sin(a))
                    pts.append(pol(r, t))
                p.append(('stroke', pts, .075))
    return p


def porthole_read(S):
    bits = []
    lo, hi = .354, .646
    for j in range(3):
        for k in range(PH_N):
            g = lambda u, v: S(*_ph_uv(j, k, u, v), 2)
            a = g(lo, lo) + g(hi, hi)
            b = g(hi, lo) + g(lo, hi)
            bits.append(0 if a < b else 1)
    return bits


# ---- Tumbler: blocks in inner or outer lanes ----
TU_EDGES = [.24, .42, .60, .78]
TU_N = [8, 12, 16]


def tumbler_prims(bits):
    p = locator() + [('disc', .16)]
    i = 0
    for j, n in enumerate(TU_N):
        r0 = TU_EDGES[j]
        h = TU_EDGES[j + 1] - r0
        for k in range(n):
            rc = r0 + h * (.75 if bits[i] else .25)
            gap = .028 / rc
            p.append(sector(rc - .2 * h, rc + .2 * h, k * TAU / n + gap, (k + 1) * TAU / n - gap, 6))
            i += 1
    return p


def tumbler_read(S):
    bits = []
    for j, n in enumerate(TU_N):
        r0 = TU_EDGES[j]
        h = TU_EDGES[j + 1] - r0
        for k in range(n):
            t = (k + .5) * TAU / n
            bits.append(1 if S(r0 + .75 * h, t, 2) < S(r0 + .25 * h, t, 2) else 0)
    return bits


# ---- Corona: eighteen four-state rays ----
CO_N = 18


def corona_prims(bits):
    p = locator() + [('disc', .13)]
    hw = .30 * TAU / CO_N
    for k in range(CO_N):
        t = (k + .5) * TAU / CO_N
        r0 = .25 if bits[2 * k] else .46
        r1 = .77 if bits[2 * k + 1] else .56
        p.append(sector(r0, r1, t - hw, t + hw, 3))
    return p


def corona_read(S, levels):
    th = (levels[0] + levels[1]) / 2
    bits = []
    for k in range(CO_N):
        t = (k + .5) * TAU / CO_N
        bits += [int(S(.335, t, 2) < th), int(S(.68, t, 3) < th)]
    return bits


# ---- Seedhead: sunflower spiral of big and small seeds ----
SE_N = 36
GOLD = math.radians(137.508)


def _seed(i):
    n = i + 3.5
    return .735 * math.sqrt(n / (SE_N + 3.5)), (n * GOLD) % TAU


def seedhead_prims(bits):
    p = locator() + [('disc', .09)]
    for i in range(SE_N):
        r, t = _seed(i)
        p.append(('dot', pol(r, t), .078 if bits[i] else .03))
    return p


def _gap_split(v):
    s = np.sort(v)
    lo, hi = len(s) // 5, len(s) - len(s) // 5
    d = np.diff(s)[lo:hi]
    i = lo + int(np.argmax(d))
    return (s[i] + s[i + 1]) / 2


def seedhead_read(S):
    v = np.array([S(*_seed(i), 5) for i in range(SE_N)])
    th = _gap_split(v)
    return [int(x < th) for x in v]


# ---- Encoder: rotary-encoder disc, four tracks of nine sectors ----
EN_EDGES = [.24, .375, .51, .645, .78]
EN_N = 9


def encoder_prims(bits):
    p = locator() + [('disc', .17)]
    for j in range(4):
        k = 0
        while k < EN_N:
            if bits[j * EN_N + k]:
                s = k
                while k < EN_N and bits[j * EN_N + k]:
                    k += 1
                p.append(sector(EN_EDGES[j], EN_EDGES[j + 1], s * TAU / EN_N, k * TAU / EN_N, 8 * (k - s)))
            else:
                k += 1
    return p


def encoder_read(S, levels):
    th = (levels[0] + levels[1]) / 2
    return [int(S((EN_EDGES[j] + EN_EDGES[j + 1]) / 2, (k + .5) * TAU / EN_N, 3) < th) for j in range(4) for k in range(EN_N)]


VARIANTS = {
    'porthole': dict(nsym=5, prims=porthole_prims, read=lambda S, L: porthole_read(S)),
    'tumbler': dict(nsym=5, prims=tumbler_prims, read=lambda S, L: tumbler_read(S)),
    'corona': dict(nsym=5, prims=corona_prims, read=corona_read),
    'seedhead': dict(nsym=5, prims=seedhead_prims, read=lambda S, L: seedhead_read(S)),
    'encoder': dict(nsym=5, prims=encoder_prims, read=encoder_read),
}


def code_prims(name, item_id):
    v = VARIANTS[name]
    return v['prims'](bc.encode_short(item_id, v['nsym']))


# ---- rendering ----
def draw_prims(img, prims, cx, cy, R, color=0):
    """img is a supersampled uint8 canvas. Coordinates use 4 fractional bits."""
    SH = 4
    F = 1 << SH
    P = lambda x, y: (int(round((cx + x * R) * F)), int(round((cy + y * R) * F)))
    C = P(0, 0)
    for pr in prims:
        kind = pr[0]
        if kind == 'disc':
            cv2.circle(img, C, int(round(pr[1] * R * F)), color, -1, cv2.LINE_8, SH)
        elif kind == 'ring':
            mask = np.zeros(img.shape, np.uint8)
            cv2.circle(mask, C, int(round(pr[2] * R * F)), 255, -1, cv2.LINE_8, SH)
            cv2.circle(mask, C, int(round(pr[1] * R * F)), 0, -1, cv2.LINE_8, SH)
            img[mask > 0] = color
        elif kind == 'poly':
            cv2.fillPoly(img, [np.array([P(*q) for q in pr[1]], np.int32)], color, cv2.LINE_8, SH)
        elif kind == 'dot':
            cv2.circle(img, P(*pr[1]), int(round(pr[2] * R * F)), color, -1, cv2.LINE_8, SH)
        elif kind == 'stroke':
            t = max(1, int(round(pr[2] * R)))
            cv2.polylines(img, [np.array([P(*q) for q in pr[1]], np.int32)], False, color, t, cv2.LINE_8, SH)


def prims_svg(prims, color='#000'):
    out, polys, strokes = [], [], {}
    for pr in prims:
        kind = pr[0]
        if kind == 'disc':
            out.append(f'<circle cx="0" cy="0" r="{pr[1]:g}" fill="{color}"></circle>')
        elif kind == 'ring':
            out.append(f'<circle cx="0" cy="0" r="{(pr[1]+pr[2])/2:g}" fill="none" stroke="{color}" stroke-width="{pr[2]-pr[1]:g}"></circle>')
        elif kind == 'poly':
            polys.append('M' + 'L'.join(f'{x:.4f} {y:.4f}' for x, y in pr[1]) + 'Z')
        elif kind == 'dot':
            out.append(f'<circle cx="{pr[1][0]:.4f}" cy="{pr[1][1]:.4f}" r="{pr[2]:g}" fill="{color}"></circle>')
        elif kind == 'stroke':
            strokes.setdefault(pr[2], []).append('M' + 'L'.join(f'{x:.4f} {y:.4f}' for x, y in pr[1]))
    if polys:
        out.append(f'<path d="{"".join(polys)}" fill="{color}"></path>')
    for w, d in strokes.items():
        out.append(f'<path d="{"".join(d)}" fill="none" stroke="{color}" stroke-width="{w:g}"></path>')
    return ''.join(out)


# ---- decoding ----
def decode(gray, name):
    v = VARIANTS[name]
    th = bc._binarize(gray)
    cnts, _ = cv2.findContours(th, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
    cnts = sorted(cnts, key=cv2.contourArea, reverse=True)[:14]
    Rc, C = 120.0, 132.0
    for c in cnts:
        A = cv2.contourArea(c)
        if A < 250 or len(c) < 24:
            continue
        P = cv2.arcLength(c, True)
        if 4 * math.pi * A / (P * P) < .72:
            continue
        (cx, cy), (d1, d2), ang = cv2.fitEllipse(c)
        if min(d1, d2) / max(d1, d2) < .72:
            continue
        a = math.radians(ang)
        ca, sa = math.cos(a), math.sin(a)
        sx, sy = 2 * Rc / d1, 2 * Rc / d2
        M = np.float32([[sx * ca, sx * sa, C - sx * (ca * cx + sa * cy)],
                        [-sy * sa, sy * ca, C - sy * (-sa * cx + ca * cy)]])
        w = cv2.warpAffine(gray, M, (264, 264), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE).astype(np.float32)

        blur = {k: cv2.blur(w, (2 * k + 1, 2 * k + 1)) for k in (2, 3, 5)}

        def raw(r, t, rad=2, dx=0.0, dy=0.0, sc=1.0):
            x, y = pol(r * Rc * sc, t)
            xi, yi = int(round(C + dx + x)), int(round(C + dy + y))
            return float(blur[rad][min(263, max(0, yi)), min(263, max(0, xi))])

        prof = np.array([raw(.865, math.radians(d), 2) for d in range(360)])
        win = 2 * KEY_DEG
        dark = prof.max() - prof
        conv = np.convolve(np.r_[dark, dark[:win]], np.ones(win), 'valid')[:360]
        t0 = math.radians((int(np.argmax(conv)) + win / 2) % 360)
        ink = np.mean([raw(.965, TAU * i / 48, 2) for i in range(48)])
        paper = float(np.percentile(prof, 70))
        if paper - ink < 25:
            continue

        def attempt(dx, dy, dt, sc, max_err):
            S = lambda r, t, rad=2: raw(r, t0 + dt + t, rad, dx, dy, sc)
            return bc.decode_short(v['read'](S, (ink, paper)), v['nsym'], max_err=max_err)

        def confirmed(got, dx, dy, dt, sc):
            """A real code still decodes when the sampling grid is nudged; a lucky misread does not."""
            hits = sum(attempt(dx + a, dy + b, dt, sc, 1) == got for a, b in ((2, 0), (-2, 0), (0, 2), (0, -2)))
            return hits >= 2

        got = attempt(0, 0, 0, 1, 1)
        if got is not None and confirmed(got, 0, 0, 0, 1):
            return got
        # Perspective moves the true centre away from the ellipse centre: search nearby, exact matches only
        for sc in (1.0, .98, 1.02):
            for dt in (0, -.03, .03, -.06, .06):
                for dx in (0, -2, 2, -4, 4, -6, 6):
                    for dy in (0, -2, 2, -4, 4, -6, 6):
                        got = attempt(dx, dy, dt, sc, 0)
                        if got is not None and confirmed(got, dx, dy, dt, sc):
                            return got
    return None
