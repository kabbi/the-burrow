"""In-border codes: the rounded frame around the ID *is* the code.
Along each straight run the border is a row of marks (dots or short dashes). Between neighbouring marks the border is
either joined (bit 1) or left open (bit 0), so it reads as a line that turns dotted or dashed in places.
Corners are always solid arcs. Same 36-bit payload as the other Burrow codes."""
import math, random
import numpy as np
import cv2
from PIL import Image, ImageDraw, ImageFont
import burrowcodes as bc
import experimental as ex

FONT_B = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
FONT_M = '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf'
PERM = random.Random(0xB0DE).sample(range(36), 36)

LABELS = {
    (24, 12): dict(inset=.9, radius=2.0, sw=.5, id_mm=3.6, name_mm=0),
    (36, 12): dict(inset=1.0, radius=2.2, sw=.55, id_mm=4.2, name_mm=0),
    (50, 24): dict(inset=1.4, radius=3.0, sw=.7, id_mm=6.5, name_mm=2.4),
    (62, 29): dict(inset=1.6, radius=3.4, sw=.75, id_mm=8.0, name_mm=2.8),
    (85, 54): dict(inset=2.0, radius=4.0, sw=.9, id_mm=12.0, name_mm=4.0),
}


def geom(size):
    L = LABELS[size]
    W, H = size
    i = L['inset']
    return L, (i, i, W - i, H - i)  # border centreline rectangle


def runs(size):
    """Straight runs (start, end, inward normal) clockwise from top-left, and how many bits each holds."""
    L, (x0, y0, x1, y1) = geom(size)
    r = L['radius']
    rr = [((x0 + r, y0), (x1 - r, y0), (0, 1)), ((x1, y0 + r), (x1, y1 - r), (-1, 0)),
          ((x1 - r, y1), (x0 + r, y1), (0, -1)), ((x0, y1 - r), (x0, y0 + r), (1, 0))]
    lens = [math.dist(a, b) for a, b, _ in rr]
    counts = [round(36 * l / sum(lens)) for l in lens]
    while sum(counts) != 36:
        if sum(counts) < 36:
            counts[int(np.argmax([l / n for l, n in zip(lens, counts)]))] += 1
        else:
            counts[int(np.argmin([l / n for l, n in zip(lens, counts)]))] -= 1
    return list(zip(rr, counts))


def marks_and_links(size):
    """Mark centres along every run, and the 36 link segments (a, b) between consecutive marks."""
    marks, links = [], []
    for ((a, b, n), k) in runs(size):
        pts = [(a[0] + (b[0] - a[0]) * j / k, a[1] + (b[1] - a[1]) * j / k) for j in range(k + 1)]
        marks += pts
        links += list(zip(pts[:-1], pts[1:]))
    return marks, links


def _seg(p, q, w):
    dx, dy = q[0] - p[0], q[1] - p[1]
    L = math.hypot(dx, dy)
    nx, ny = -dy / L * w / 2, dx / L * w / 2
    return ('poly', [(p[0] + nx, p[1] + ny), (q[0] + nx, q[1] + ny), (q[0] - nx, q[1] - ny), (p[0] - nx, p[1] - ny)])


def _corners(size):
    L, (x0, y0, x1, y1) = geom(size)
    r, sw = L['radius'], L['sw']
    out = []
    for cx, cy, a0 in ((x1 - r, y0 + r, -90), (x1 - r, y1 - r, 0), (x0 + r, y1 - r, 90), (x0 + r, y0 + r, 180)):
        pts = [(cx + r * math.cos(math.radians(a0 + 90 * t / 12)), cy + r * math.sin(math.radians(a0 + 90 * t / 12))) for t in range(13)]
        out.append(('stroke', pts, sw))
    return out


def place(bits):
    return [bits[PERM[p]] for p in range(36)]


def unplace(placed):
    out = [0] * 36
    for p, b in enumerate(placed):
        out[PERM[p]] = b
    return out


def _mids(a, b):
    """Extra dots inside an open link, so no gap is longer than about 1.4 mm (keeps the border easy to find)."""
    n = max(0, round(math.dist(a, b) / 1.4) - 1)
    return [(a[0] + (b[0] - a[0]) * j / (n + 1), a[1] + (b[1] - a[1]) * j / (n + 1)) for j in range(1, n + 1)]


def sample_points(style, a, b):
    """Where to look for ink in a link: the middle of its gaps when open. Joined links are ink everywhere."""
    if style == 'morse':
        pts = [a] + _mids(a, b) + [b]
        gaps = [((p[0] + q[0]) / 2, (p[1] + q[1]) / 2) for p, q in zip(pts[:-1], pts[1:])]
        return [gaps[0], gaps[-1]] if len(gaps) > 1 else gaps
    return [((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)]


def morse_prims(size, bits):
    L, _ = geom(size)
    sw = L['sw']
    marks, links = marks_and_links(size)
    p = _corners(size) + [('dot', m, sw * .62) for m in marks]
    for (a, b), bit in zip(links, place(bits)):
        if bit:
            p.append(_seg(a, b, sw))
        else:
            p += [('dot', m, sw * .62) for m in _mids(a, b)]
    return p


def stitch_prims(size, bits):
    L, _ = geom(size)
    sw = L['sw']
    marks, links = marks_and_links(size)
    p = _corners(size)
    for (a, b), bit in zip(links, place(bits)):
        if bit:
            p.append(_seg(a, b, sw))
        else:  # open link: a short dash at each end, gap in the middle
            f = .3
            p.append(_seg(a, (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f), sw))
            p.append(_seg((b[0] - (b[0] - a[0]) * f, b[1] - (b[1] - a[1]) * f), b, sw))
    return p


STYLES = {'morse': morse_prims, 'stitch': stitch_prims}


def prims(style, size, item_id):
    return STYLES[style](size, bc.encode_short(item_id, 5))


def text_items(size, item_id, name):
    L, (x0, y0, x1, y1) = geom(size)
    cx = (x0 + x1) / 2
    if L['name_mm'] and name:
        return [('B-%04d' % item_id, cx, (y0 + y1) / 2 - .2, L['id_mm'], 'bold'),
                (name, cx, (y0 + y1) / 2 + L['id_mm'] * .2 + L['name_mm'] * 1.15, L['name_mm'], 'mono')]
    return [('B-%04d' % item_id, cx, (y0 + y1) / 2 + L['id_mm'] * .36, L['id_mm'], 'bold')]


def label_svg(style, size, item_id, name, px_per_mm):
    W, H = size
    body = ex.prims_svg(prims(style, size, item_id))
    for t, x, y, fs, kind in text_items(size, item_id, name):
        fam = "Space Grotesk, sans-serif" if kind == 'bold' else "JetBrains Mono, monospace"
        body += f'<text x="{x:.3f}" y="{y:.3f}" text-anchor="middle" font-family="{fam}" font-weight="{700 if kind == "bold" else 500}" font-size="{fs:g}" fill="#000">{t}</text>'
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{W*px_per_mm:.2f}" height="{H*px_per_mm:.2f}" viewBox="0 0 {W} {H}" role="img" '
            f'aria-label="Label B-{item_id:04d}" style="display:block;flex:none;background:#fff">{body}</svg>')


def label_raster(style, size, item_id, name, dpi, ss=4):
    W, H = size
    k = dpi / 25.4
    img = ex.raster(prims(style, size, item_id), (0, 0, W, H), k, ss=6)
    big = Image.fromarray(cv2.resize(img, None, fx=ss, fy=ss, interpolation=cv2.INTER_NEAREST))
    d = ImageDraw.Draw(big)
    for t, x, y, fs, kind in text_items(size, item_id, name):
        f = ImageFont.truetype(FONT_B if kind == 'bold' else FONT_M, max(6, int(fs * k * ss)))
        d.text((x * k * ss, y * k * ss), t, font=f, fill=0, anchor='ms')
    small = cv2.resize(np.array(big), (img.shape[1], img.shape[0]), interpolation=cv2.INTER_AREA)
    return (small > 127).astype(np.uint8) * 255


# ---------- decoding ----------
def _refine4(q, pts):
    lines = []
    for i in range(4):
        a, b = q[i], q[(i + 1) % 4]
        ab = b - a
        L = float(np.dot(ab, ab))
        t = ((pts - a) @ ab) / L
        d = np.abs((pts - a) @ np.array([-ab[1], ab[0]])) / math.sqrt(L)
        sel = pts[(t > .2) & (t < .8) & (d < .06 * math.sqrt(L) + 2)]
        if len(sel) < 5:
            return None
        vx, vy, x0, y0 = cv2.fitLine(sel, cv2.DIST_HUBER, 0, .01, .01).ravel()
        lines.append((np.array([x0, y0]), np.array([vx, vy])))
    out = []
    for i in range(4):
        (p1, d1), (p2, d2) = lines[i - 1], lines[i]
        A = np.array([d1, -d2]).T
        if abs(np.linalg.det(A)) < 1e-6:
            return None
        s_, _ = np.linalg.solve(A, p2 - p1)
        out.append(p1 + s_ * d1)
    return np.float32(out)


def _candidates(gray):
    """Close the gaps in the border, then take the hole inside it: a rounded rectangle.
    Gaps can be anything from a few to ~90 px, so close at a few kernel sizes on a small image pyramid."""
    seen = []
    for f in (1.0, .5, .25):
        g = gray if f == 1 else cv2.resize(gray, None, fx=f, fy=f, interpolation=cv2.INTER_AREA)
        if min(g.shape) < 60:
            continue
        # black-hat keeps thin dark marks (border, text) and drops large dark surroundings, so the
        # label's own edge against a dark surface cannot merge with the border when we close the gaps
        bh = cv2.morphologyEx(g, cv2.MORPH_BLACKHAT, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13)))
        t, _ = cv2.threshold(bh, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        for th, k in [(th_, k_) for th_ in (bc._binarize(g), ((bh > max(t, 18)) * 255).astype(np.uint8)) for k_ in (5, 9, 13, 17, 21, 25)]:
            cl = cv2.morphologyEx(th, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
            cnts, hier = cv2.findContours(cl, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_NONE)
            if hier is None:
                continue
            for i, c in enumerate(cnts):
                if hier[0][i][3] == -1 or cv2.contourArea(c) < 400 * f * f:
                    continue
                rect = cv2.minAreaRect(c)
                if min(rect[1]) < 12 * f:
                    continue
                q = cv2.boxPoints(rect).astype(np.float32)
                cen = q.mean(0)
                q = q[np.argsort(np.arctan2(q[:, 1] - cen[1], q[:, 0] - cen[0]))]
                q2 = _refine4(q, c.reshape(-1, 2).astype(np.float32))
                if q2 is None:
                    continue
                q2 = q2 / f
                if any(np.abs(q2 - s_).max() < 4 / f for s_ in seen):
                    continue
                seen.append(q2)
    seen.sort(key=lambda q: -cv2.contourArea(q))
    return seen[:8]


def decode(gray, style, size):
    L, (x0, y0, x1, y1) = geom(size)
    W, H = size
    sw = L['sw']
    marks, links = marks_and_links(size)
    K = 14.0
    # after closing, the hole's straight edges sit on the inner edge of the border stroke
    model = np.float32([(x0 + sw / 2, y0 + sw / 2), (x1 - sw / 2, y0 + sw / 2), (x1 - sw / 2, y1 - sw / 2), (x0 + sw / 2, y1 - sw / 2)])
    for q in _candidates(gray):
        rolls = (0, 2) if np.linalg.norm(q[1] - q[0]) >= np.linalg.norm(q[2] - q[1]) else (1, 3)
        for r in rolls:
            Hm = cv2.getPerspectiveTransform(model * K, np.roll(q, -r, axis=0))
            w = cv2.warpPerspective(gray, np.linalg.inv(Hm), (int(W * K), int(H * K)), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            w = cv2.blur(w.astype(np.float32), (3, 3))
            Wp, Hp = w.shape[1], w.shape[0]

            def S(x, y, dx=0.0, dy=0.0, sc=1.0):
                X = (W / 2 + (x - W / 2) * sc) * K + dx
                Y = (H / 2 + (y - H / 2) * sc) * K + dy
                return float(w[min(Hp - 1, max(0, int(round(Y)))), min(Wp - 1, max(0, int(round(X))))])

            def levels(dx, dy, sc):
                ink = np.mean([S(*m, dx, dy, sc) for m in marks])
                inside = [((x0 + x1) / 2, y0 + 1.2 * L['radius']), ((x0 + x1) / 2, y1 - 1.2 * L['radius']),
                          (x0 + .9 * L['radius'], (y0 + y1) / 2), (x1 - .9 * L['radius'], (y0 + y1) / 2)]
                paper = np.mean([S(x, y, dx, dy, sc) for x, y in inside])
                return ink, paper

            def attempt(dx, dy, sc, me):
                ink, paper = levels(dx, dy, sc)
                if paper - ink < 25:
                    return None
                t = (ink + paper) / 2
                bits = [int(np.mean([S(x, y, dx, dy, sc) for x, y in sample_points(style, a, b)]) < t) for a, b in links]
                return bc.decode_short(unplace(bits), 5, max_err=me)

            def confirmed(g, dx, dy, sc):
                return sum(attempt(dx + a, dy + b, sc, 1) == g for a, b in ((1.5, 0), (-1.5, 0), (0, 1.5), (0, -1.5))) >= 2

            g = attempt(0, 0, 1, 1)
            if g is not None and confirmed(g, 0, 0, 1):
                return g
            for sc in (1.0, .985, 1.015):
                for dx in (0, -2, 2, -4, 4):
                    for dy in (0, -2, 2):
                        g = attempt(dx, dy, sc, 0)
                        if g is not None and confirmed(g, dx, dy, sc):
                            return g
    return None
