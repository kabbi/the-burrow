"""Simulated phone photos of die-cut round labels: the label is a disc on a surface, printed slightly off-centre."""
import sys, json, math, random
from multiprocessing import Pool
import numpy as np, cv2
import roundcodes as rc, roundlabels as rl

cv2.setNumThreads(1)


def photo_round(sym, dpi, ppmm, rng, misreg_mm=.35, tilt=25):
    D = sym.shape[0]
    scale = ppmm * 25.4 / dpi
    # die-cut registration error: the print shifts relative to the cut edge
    a = rng.uniform(0, rc.TAU)
    off = rng.uniform(0, misreg_mm) * dpi / 25.4
    M0 = np.float32([[1, 0, off * math.cos(a)], [0, 1, off * math.sin(a)]])
    s = cv2.warpAffine(sym, M0, (D, D), flags=cv2.INTER_NEAREST, borderValue=255)
    s = cv2.GaussianBlur(s, (0, 0), .45 * dpi / 180)
    big = cv2.resize(s, None, fx=scale, fy=scale, interpolation=cv2.INTER_AREA if scale < 1 else cv2.INTER_LINEAR).astype(np.float32)
    h, w = big.shape
    mask = np.zeros((h, w), np.float32)
    cv2.circle(mask, (w // 2, h // 2), w // 2 - 1, 1.0, -1, cv2.LINE_AA)
    W = H = int(w * 1.7) + 60
    bg = rng.uniform(60, 190)
    ax, ay = math.radians(rng.uniform(-tilt, tilt)), math.radians(rng.uniform(-tilt, tilt))
    rot = math.radians(rng.uniform(0, 360))
    f = W * 1.6
    src = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]]
    dst = []
    for x, y in src:
        xr, yr = x * math.cos(rot) - y * math.sin(rot), x * math.sin(rot) + y * math.cos(rot)
        z = xr * math.sin(ay) + yr * math.sin(ax)
        k = f / (f + z)
        dst.append([W / 2 + xr * math.cos(ay) * k, H / 2 + yr * math.cos(ax) * k])
    M = cv2.getPerspectiveTransform(np.float32([[0, 0], [w, 0], [w, h], [0, h]]), np.float32(dst))
    wb = cv2.warpPerspective(big, M, (W, H), flags=cv2.INTER_LINEAR)
    wm = cv2.warpPerspective(mask, M, (W, H), flags=cv2.INTER_LINEAR)
    out = bg * (1 - wm) + wb * wm
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    g = 1 + rng.uniform(-.28, .28) * (xx / W - .5) + rng.uniform(-.28, .28) * (yy / H - .5)
    out = (out * .82 + 22) * g
    out = cv2.GaussianBlur(out, (0, 0), rng.uniform(.5, 1.3))
    out += np.random.default_rng(rng.randrange(1 << 30)).normal(0, 5, out.shape).astype(np.float32)
    out = np.clip(out, 0, 255).astype(np.uint8)
    _, j = cv2.imencode('.jpg', out, [cv2.IMWRITE_JPEG_QUALITY, 75])
    return cv2.imdecode(j, cv2.IMREAD_GRAYSCALE)


def job(a):
    variant, dia, dpi, ppmm, trials, seed = a
    rng = random.Random(seed)
    ok = wrong = 0
    for _ in range(trials):
        i = rng.randrange(1, 9999)
        img = photo_round(rl.label_raster(variant, dia, dpi, i), dpi, ppmm, rng)
        got = rc.decode(img, variant)
        ok += got == i
        wrong += (got is not None and got != i)
    return (variant, dia, dpi, ppmm, ok / trials, wrong)


if __name__ == '__main__':
    trials = int(sys.argv[1]) if len(sys.argv) > 1 else 30
    dias = [int(x) for x in sys.argv[2].split(',')] if len(sys.argv) > 2 else [12, 24]
    dpis = [int(x) for x in sys.argv[3].split(',')] if len(sys.argv) > 3 else [300]
    jobs = []
    for v in rc.VARIANTS:
        for d in dias:
            for dpi in dpis:
                for p in ((12, 20, 32) if d <= 24 else (8, 12, 20)):
                    jobs.append((v, d, dpi, p, trials, 1000 + d + p))
    res = {}
    with Pool() as pool:
        for v, d, dpi, p, r, w in pool.imap_unordered(job, jobs):
            res.setdefault(v, {}).setdefault(f'{d}@{dpi}', {})[str(p)] = [round(r, 3), w]
            print(v, d, dpi, p, r, w, flush=True)
    json.dump(res, open(f'round_{trials}.json', 'w'), indent=1)
