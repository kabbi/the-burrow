"""Experimental Burrow codes. Same 36-bit payload as the round family (burrowcodes.encode_short, nsym=5).
Honeycomb, Hive: hexagonal, with a hexagon frame. Constellation, Crackle: no border, found by three ring anchors."""
import math, random
import numpy as np
import cv2
from scipy.spatial import Voronoi
import burrowcodes as bc

S3 = math.sqrt(3)


# ---------------- primitives ----------------
# ('poly', pts) filled · ('hole', outer, inner) filled with hole · ('dot', (x,y), r) · ('ring', (x,y), r0, r1) · ('stroke', pts, w)
def prims_svg(prims):
    polys, out, strokes = [], [], {}
    for p in prims:
        k = p[0]
        if k == 'poly':
            polys.append('M' + 'L'.join(f'{x:.4f} {y:.4f}' for x, y in p[1]) + 'Z')
        elif k == 'hole':
            polys.append('M' + 'L'.join(f'{x:.4f} {y:.4f}' for x, y in p[1]) + 'Z'
                         + 'M' + 'L'.join(f'{x:.4f} {y:.4f}' for x, y in p[2][::-1]) + 'Z')
        elif k == 'dot':
            out.append(f'<circle cx="{p[1][0]:.4f}" cy="{p[1][1]:.4f}" r="{p[2]:.4f}" fill="#000"></circle>')
        elif k == 'ring':
            out.append(f'<circle cx="{p[1][0]:.4f}" cy="{p[1][1]:.4f}" r="{(p[2]+p[3])/2:.4f}" fill="none" stroke="#000" stroke-width="{p[3]-p[2]:.4f}"></circle>')
        elif k == 'stroke':
            strokes.setdefault(round(p[2], 5), []).append('M' + 'L'.join(f'{x:.4f} {y:.4f}' for x, y in p[1]))
    if polys:
        out.insert(0, f'<path d="{"".join(polys)}" fill="#000" fill-rule="evenodd"></path>')
    for w, d in strokes.items():
        out.append(f'<path d="{"".join(d)}" fill="none" stroke="#000" stroke-width="{w:g}" stroke-linecap="round"></path>')
    return ''.join(out)


def raster(prims, bbox, px_per_unit, ss=6):
    x0, y0, x1, y1 = bbox
    k = px_per_unit * ss
    W, H = int(math.ceil((x1 - x0) * k)), int(math.ceil((y1 - y0) * k))
    img = np.full((H, W), 255, np.uint8)
    SH = 4
    F = 1 << SH
    P = lambda x, y: (int(round((x - x0) * k * F)), int(round((y - y0) * k * F)))
    for p in prims:
        kd = p[0]
        if kd == 'poly':
            cv2.fillPoly(img, [np.array([P(*q) for q in p[1]], np.int32)], 0, cv2.LINE_8, SH)
        elif kd == 'hole':
            cv2.fillPoly(img, [np.array([P(*q) for q in p[1]], np.int32)], 0, cv2.LINE_8, SH)
            cv2.fillPoly(img, [np.array([P(*q) for q in p[2]], np.int32)], 255, cv2.LINE_8, SH)
        elif kd == 'dot':
            cv2.circle(img, P(*p[1]), int(round(p[2] * k * F)), 0, -1, cv2.LINE_8, SH)
        elif kd == 'ring':
            cv2.circle(img, P(*p[1]), int(round(p[3] * k * F)), 0, -1, cv2.LINE_8, SH)
            cv2.circle(img, P(*p[1]), int(round(p[2] * k * F)), 255, -1, cv2.LINE_8, SH)
        elif kd == 'stroke':
            cv2.polylines(img, [np.array([P(*q) for q in p[1]], np.int32)], False, 0, max(1, int(round(p[2] * k))), cv2.LINE_8, SH)
    small = cv2.resize(img, (W // ss, H // ss), interpolation=cv2.INTER_AREA)
    return (small > 127).astype(np.uint8) * 255


# ---------------- hex family ----------------
def _cells():
    c = []
    for q in range(-3, 4):
        for r in range(-3, 4):
            if max(abs(q), abs(r), abs(q + r)) <= 3 and (q, r) != (0, 0):
                x, y = S3 * (q + r / 2), 1.5 * r
                ring = max(abs(q), abs(r), abs(q + r))
                c.append((ring, math.atan2(y, x) % (2 * math.pi), x, y))
    c.sort()
    return [(x, y) for _, _, x, y in c]


CELLS = _cells()  # 36 cell centres, cell circumradius 1, pointy-top
HEX_IN, HEX_T = 6.0, 0.9  # frame inner apothem, thickness (cell units)


def hexagon(cx, cy, R, rot):
    return [(cx + R * math.cos(math.radians(rot + 60 * i)), cy + R * math.sin(math.radians(rot + 60 * i))) for i in range(6)]


def frame_verts(apothem):
    return hexagon(0, 0, apothem / math.cos(math.radians(30)), 0)  # flat-top frame, vertex at 0 degrees


HEX_BBOX = (-(HEX_IN + HEX_T) / math.cos(math.radians(30)), -(HEX_IN + HEX_T), (HEX_IN + HEX_T) / math.cos(math.radians(30)), HEX_IN + HEX_T)


def honeycomb_prims(bits):
    p = [('hole', frame_verts(HEX_IN + HEX_T), frame_verts(HEX_IN)), ('poly', hexagon(0, 0, .86, 30))]
    for (x, y), b in zip(CELLS, bits):
        if b:
            p.append(('poly', hexagon(x, y, .86, 30)))
    return p


def _hive_tile(cx, cy, kind, w):
    v = hexagon(cx, cy, 1, -90)  # pointy-top vertices v0..v5
    m = [((v[i][0] + v[(i + 1) % 6][0]) / 2, (v[i][1] + v[(i + 1) % 6][1]) / 2) for i in range(6)]  # m_i on edge v_i v_i+1
    out = []
    for k in ((1, 3, 5) if kind else (0, 2, 4)):
        vx, vy = v[k]
        a0 = math.atan2(m[(k - 1) % 6][1] - vy, m[(k - 1) % 6][0] - vx)
        a1 = math.atan2(m[k][1] - vy, m[k][0] - vx)
        d = (a1 - a0 + math.pi) % (2 * math.pi) - math.pi
        pts = [(vx + .5 * math.cos(a0 + d * t / 10), vy + .5 * math.sin(a0 + d * t / 10)) for t in range(11)]
        out.append(('stroke', pts, w))
    return out


def hive_prims(bits):
    p = [('hole', frame_verts(HEX_IN + HEX_T), frame_verts(HEX_IN))]
    p += _hive_tile(0, 0, 0, .3)
    for (x, y), b in zip(CELLS, bits):
        p += _hive_tile(x, y, b, .3)
    return p


def _hex_locate(gray):
    th = bc._binarize(gray)
    cnts, _ = cv2.findContours(th, cv2.RETR_LIST, cv2.CHAIN_APPROX_NONE)
    out = []
    for c in sorted(cnts, key=cv2.contourArea, reverse=True)[:12]:
        if cv2.contourArea(c) < 300:
            continue
        ap = cv2.approxPolyDP(c, 0.025 * cv2.arcLength(c, True), True)
        if len(ap) == 6 and cv2.isContourConvex(ap):
            q = ap.reshape(6, 2).astype(np.float32)
            cen = q.mean(0)
            q = q[np.argsort(np.arctan2(q[:, 1] - cen[1], q[:, 0] - cen[0]))]
            out.append(_refine(q, c.reshape(-1, 2).astype(np.float32)))
    return out


def _refine(q, pts):
    """Fit a line to the contour points of each side (middle 70% only) and intersect neighbours."""
    lines = []
    for i in range(6):
        a, b = q[i], q[(i + 1) % 6]
        ab = b - a
        L = float(np.dot(ab, ab))
        t = ((pts - a) @ ab) / L
        d = np.abs((pts - a) @ np.array([-ab[1], ab[0]])) / math.sqrt(L)
        sel = pts[(t > .15) & (t < .85) & (d < .08 * math.sqrt(L))]
        if len(sel) < 5:
            return q
        vx, vy, x0, y0 = cv2.fitLine(sel, cv2.DIST_HUBER, 0, .01, .01).ravel()
        lines.append((np.array([x0, y0]), np.array([vx, vy])))
    out = []
    for i in range(6):
        (p1, d1), (p2, d2) = lines[i - 1], lines[i]
        A = np.array([d1, -d2]).T
        if abs(np.linalg.det(A)) < 1e-6:
            return q
        s_, _ = np.linalg.solve(A, p2 - p1)
        out.append(p1 + s_ * d1)
    return np.float32(out)


def _hex_decode(gray, read):
    model = np.float32(frame_verts(HEX_IN + HEX_T))
    model = model[np.argsort(np.arctan2(model[:, 1], model[:, 0]))]
    K, C = 14.0, 120.0
    for q in _hex_locate(gray):
        for rot in range(6):
            H, _ = cv2.findHomography(model * K + C, np.roll(q, rot, axis=0))
            if H is None:
                continue
            w = cv2.warpPerspective(gray, np.linalg.inv(H), (240, 240), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            w = cv2.blur(w.astype(np.float32), (3, 3))
            S = lambda x, y, dx=0, dy=0: float(w[min(239, max(0, int(round(C + dy + y * K)))), min(239, max(0, int(round(C + dx + x * K))))])
            fr = [frame_verts(HEX_IN + HEX_T / 2)[i] for i in range(6)]
            ink = np.mean([S(x, y) for x, y in fr])
            paper = np.mean([S(.5 * (fr[i][0] + fr[(i + 1) % 6][0]) * (HEX_IN - .25) / (HEX_IN + HEX_T / 2),
                               .5 * (fr[i][1] + fr[(i + 1) % 6][1]) * (HEX_IN - .25) / (HEX_IN + HEX_T / 2)) for i in range(6)])
            if paper - ink < 25:
                continue

            def attempt(dx, dy, me):
                return bc.decode_short(read(lambda x, y: S(x, y, dx, dy), (ink + paper) / 2), 5, max_err=me)

            def confirmed(g, dx, dy):
                return sum(attempt(dx + a, dy + b, 1) == g for a, b in ((2, 0), (-2, 0), (0, 2), (0, -2))) >= 2

            g = attempt(0, 0, 1)
            if g is not None and confirmed(g, 0, 0):
                return g
            for dx in (-2, 0, 2):
                for dy in (-2, 0, 2):
                    g = attempt(dx, dy, 0)
                    if g is not None and confirmed(g, dx, dy):
                        return g
    return None


def honeycomb_read(S, t):
    return [int(S(x, y) < t) for x, y in CELLS]


def hive_read(S, t):
    bits = []
    for cx, cy in CELLS:
        v = hexagon(cx, cy, 1, -90)
        a = sum(S(cx + .5 * (v[k][0] - cx), cy + .5 * (v[k][1] - cy)) for k in (1, 3, 5))
        b = sum(S(cx + .5 * (v[k][0] - cx), cy + .5 * (v[k][1] - cy)) for k in (0, 2, 4))
        bits.append(int(a < b))
    return bits


# ---------------- borderless family ----------------
ANCH = [((0.0, 0.0), .078, .14), ((1.0, 0.0), .06, .11), ((.32, .82), .048, .088)]  # centre, inner r, outer r


def _scatter(n, mind, seed, box, avoid=.2):
    rng = random.Random(seed)
    pts = []
    tries = 0
    while len(pts) < n and tries < 200000:
        tries += 1
        x, y = rng.uniform(box[0], box[2]), rng.uniform(box[1], box[3])
        # soft, irregular region: inside a wobbly blob around the anchor triangle
        a = math.atan2(y - .3, x - .45)
        rad = .78 + .12 * math.sin(3 * a + 1.3) + .07 * math.sin(5 * a)
        if math.hypot((x - .45) / 1.05, (y - .3) / .85) > rad:
            continue
        if any(math.hypot(x - c[0], y - c[1]) < avoid + o for c, _, o in ANCH):
            continue
        if all(math.hypot(x - u, y - v) >= mind for u, v in pts):
            pts.append((x, y))
    assert len(pts) == n, len(pts)
    return pts


STARS = _scatter(36, .16, 7, (-.45, -.45, 1.35, 1.05), avoid=.08)
STAR_R = (.052, .0)  # dot radius for 1; nothing for 0
SEEDS = _scatter(36, .15, 11, (-.45, -.45, 1.35, 1.05), avoid=.16)
BL_BBOX = (-.55, -.55, 1.45, 1.15)


def _anchor_prims():
    return [('ring', c, r0, r1) for c, r0, r1 in ANCH]


def constellation_prims(bits):
    p = _anchor_prims()
    for (x, y), b in zip(STARS, bits):
        if b:
            p.append(('dot', (x, y), STAR_R[0]))
    return p


def _crackle_cells():
    ghosts = [c for c, _, _ in ANCH]
    for (ax, ay), _, ro in ANCH:  # white moat around each anchor
        ghosts += [(ax + (ro + .07) * math.cos(t * math.pi / 4), ay + (ro + .07) * math.sin(t * math.pi / 4)) for t in range(8)]
    for i in range(40):
        a = 2 * math.pi * i / 40
        rad = .96 + .12 * math.sin(3 * a + 1.3) + .07 * math.sin(5 * a)
        ghosts.append((.45 + 1.05 * rad * math.cos(a), .3 + .85 * rad * math.sin(a)))
    vor = Voronoi(np.array(SEEDS + ghosts))
    cells = []
    for i in range(36):
        reg = vor.regions[vor.point_region[i]]
        assert -1 not in reg
        poly = vor.vertices[reg]
        sx, sy = SEEDS[i]
        poly = [(sx + .80 * (x - sx), sy + .80 * (y - sy)) for x, y in poly]
        cells.append(poly)
    return cells


CRACK = _crackle_cells()


def crackle_prims(bits):
    p = _anchor_prims()
    for poly, b in zip(CRACK, bits):
        if b:
            p.append(('poly', poly))
    return p


def _anchors(gray):
    th = bc._binarize(gray)
    cnts, hier = cv2.findContours(th, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
    if hier is None:
        return []
    hier = hier[0]
    cand = []
    for i, c in enumerate(cnts):
        ch = hier[i][2]
        if hier[i][3] != -1 or ch == -1:
            continue
        A = cv2.contourArea(c)
        if A < 30:
            continue
        a2 = cv2.contourArea(cnts[ch])
        P = cv2.arcLength(c, True)
        if not (.12 < a2 / A < .55) or 4 * math.pi * A / (P * P) < .7:
            continue
        # a real ring has a paper-bright hole; a big solid shape can look hollow after adaptive thresholding
        x, y, bw, bh = cv2.boundingRect(c)
        mk = np.zeros((bh + 2, bw + 2), np.uint8)
        cv2.drawContours(mk, [cnts[ch] - [x - 1, y - 1]], -1, 255, -1)
        mk = cv2.erode(mk, np.ones((3, 3), np.uint8))
        mo = np.zeros_like(mk)
        cv2.drawContours(mo, [c - [x - 1, y - 1]], -1, 255, -1)
        mo[cv2.dilate(mk, np.ones((5, 5), np.uint8)) > 0] = 0
        roi = gray[max(0, y - 1):y + bh + 1, max(0, x - 1):x + bw + 1]
        if roi.shape != mk.shape or mk.sum() == 0 or mo.sum() == 0:
            continue
        hole, ring = roi[mk > 0].mean(), roi[mo > 0].mean()
        if hole - ring < 20:
            continue
        m = cv2.moments(c)
        cand.append((A, (m['m10'] / m['m00'], m['m01'] / m['m00'])))
    cand.sort(reverse=True)
    out = []
    from itertools import combinations
    for combo in combinations(cand[:6], 3):
        A = [c[0] for c in combo]
        if A[0] / A[2] > 1.6 and A[0] / A[1] > 1.15 and A[1] / A[2] > 1.15:
            out.append([c[1] for c in combo])
    return out


def _bl_decode(gray, read, pts):
    K, O = 110.0, np.float32([60, 60])
    W, H = int((BL_BBOX[2] - BL_BBOX[0]) * K), int((BL_BBOX[3] - BL_BBOX[1]) * K)
    src_model = np.float32([c for c, _, _ in ANCH])
    for img_pts in _anchors(gray):
        M = cv2.getAffineTransform(np.float32(img_pts), (src_model - np.float32(BL_BBOX[:2])) * K)
        w = cv2.warpAffine(gray, M, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        w = cv2.blur(w.astype(np.float32), (5, 5))
        def S(x, y, dx=0, dy=0, sc=1.0):
            cx, cy = .45, .3
            X = (cx + (x - cx) * sc - BL_BBOX[0]) * K + dx
            Y = (cy + (y - cy) * sc - BL_BBOX[1]) * K + dy
            return float(w[min(H - 1, max(0, int(round(Y)))), min(W - 1, max(0, int(round(X))))])
        ink = np.mean([S(c[0] + (r0 + r1) / 2, c[1]) for c, r0, r1 in ANCH])
        paper = float(np.median([S(x, y) for x, y in np.random.default_rng(1).uniform(-.5, 1.4, (60, 2))]))
        if paper - ink < 25:
            continue

        def attempt(dx, dy, sc, me):
            return bc.decode_short(read(lambda x, y: S(x, y, dx, dy, sc), (ink + paper) / 2), 5, max_err=me)

        def confirmed(g, dx, dy, sc):
            return sum(attempt(dx + a, dy + b, sc, 1) == g for a, b in ((2, 0), (-2, 0), (0, 2), (0, -2))) >= 2

        g = attempt(0, 0, 1, 1)
        if g is not None and confirmed(g, 0, 0, 1):
            return g
        for sc in (1, .97, 1.03):
            for dx in (-4, -2, 0, 2, 4):
                for dy in (-4, -2, 0, 2, 4):
                    g = attempt(dx, dy, sc, 0)
                    if g is not None and confirmed(g, dx, dy, sc):
                        return g
    return None


def constellation_read(S, t):
    return [int(S(x, y) < t) for x, y in STARS]


def crackle_read(S, t):
    return [int(S(x, y) < t) for x, y in SEEDS]


VARIANTS = {
    'honeycomb': dict(prims=honeycomb_prims, bbox=HEX_BBOX, decode=lambda g: _hex_decode(g, honeycomb_read)),
    'hive': dict(prims=hive_prims, bbox=HEX_BBOX, decode=lambda g: _hex_decode(g, hive_read)),
    'constellation': dict(prims=constellation_prims, bbox=BL_BBOX, decode=lambda g: _bl_decode(g, constellation_read, STARS)),
    'crackle': dict(prims=crackle_prims, bbox=BL_BBOX, decode=lambda g: _bl_decode(g, crackle_read, SEEDS)),
}


def code_prims(name, i):
    return VARIANTS[name]['prims'](bc.encode_short(i, 5))


def code_raster(name, i, width_mm, dpi):
    v = VARIANTS[name]
    x0, y0, x1, y1 = v['bbox']
    return raster(code_prims(name, i), v['bbox'], width_mm / (x1 - x0) / 25.4 * dpi)


def code_svg(name, i, width_px):
    v = VARIANTS[name]
    x0, y0, x1, y1 = v['bbox']
    h = width_px * (y1 - y0) / (x1 - x0)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{width_px:.2f}" height="{h:.2f}" viewBox="{x0:.4f} {y0:.4f} {x1-x0:.4f} {y1-y0:.4f}" '
            f'role="img" aria-label="Experimental code B-{i:04d}" style="display:block;flex:none">{prims_svg(code_prims(name, i))}</svg>')
