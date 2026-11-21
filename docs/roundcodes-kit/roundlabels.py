"""Round label layouts. One description drives both the SVG and the raster used for scan tests."""
import math
import numpy as np
import cv2
from PIL import Image, ImageDraw, ImageFont
import roundcodes as rc

FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf'
ADV = .6  # mono advance per em

ITEMS = {
    12: dict(id=332),
    24: dict(id=333, top='B-0333', bottom='WIRE STRIPPER'),
    38: dict(id=329, top='B-0329', bottom='COFFEE GRINDER'),
    58: dict(id=327, top='KLARSTEIN MICROWAVE', bottom='B-0327 · COOKING ROOM', top2='SN 7K2-4491-0A', bottom2='BOUGHT 14 MAR 2024'),
}
STYLES = {'porthole': 'rim', 'tumbler': 'dial', 'corona': 'seal', 'seedhead': 'plain', 'encoder': 'band'}
CODE_D = {12: 9.4, 24: 13.6, 38: 21.0, 58: 30.0}


def arc(txt, r, size, bottom=False, color='#000', track=1.08):
    return dict(k='arc', txt=txt, r=r, size=size, bottom=bottom, color=color, track=track)


def layout(variant, dia):
    """List of items in mm around the label centre."""
    R = dia / 2
    it = ITEMS[dia]
    style = STYLES[variant]
    cr = CODE_D[dia] / 2
    out = []
    if dia == 12:
        return [dict(k='code', variant=variant, id=it['id'], r=cr)]
    fg = '#000'
    size = {24: 1.9, 38: 2.7, 58: 3.0}[dia]
    outer_edge = R - {24: 1.0, 38: 1.4, 58: 1.8}[dia]
    if style == 'rim':
        out.append(dict(k='ring', r0=R - .85, r1=R - .55, color='#000'))
        outer_edge = R - 1.45
    elif style == 'dial':
        n = 60
        for i in range(n):
            major = i % 5 == 0
            out.append(dict(k='tick', t=i * rc.TAU / n, r0=R - (1.5 if major else 1.05), r1=R - .55, w=.26 if major else .17))
        outer_edge = R - (2.6 if dia == 58 else 1.95)
    elif style == 'seal':
        out.append(dict(k='ring', r0=R - 1.05, r1=R - .55, color='#000'))
        out.append(dict(k='ring', r0=R - 1.5, r1=R - 1.32, color='#000'))
        outer_edge = R - 2.0
    elif style == 'band':
        inner = cr + {24: 1.15, 38: 1.5, 58: 1.7}[dia]
        out.append(dict(k='ring', r0=inner, r1=R - .55, color='#000'))
        fg = '#fff'
        outer_edge = R - .95
    # baseline radius so the glyphs sit centred in the free band
    if dia == 58:
        band_in = cr + 1.9
        mid = band_in + 2.9
        out.append(arc(it['top2'], mid - .75, 2.1, False, fg))
        out.append(arc(it['bottom2'], mid - .75, 2.1, True, fg))
        base = outer_edge - size * .95
    else:
        inner_edge = (cr + {24: 1.15, 38: 1.5}[dia]) if style == 'band' else cr + .7
        base = (inner_edge + outer_edge) / 2 - size * .36
    out.append(arc(it['top'], base, size, False, fg))
    out.append(arc(it['bottom'], base, size, True, fg))
    out.append(dict(k='code', variant=variant, id=it['id'], r=cr))
    return out


def glyphs(a):
    """Yield (char, x, y, rotation_deg) in mm; rotation clockwise."""
    n = len(a['txt'])
    adv = a['size'] * ADV * a['track']
    if a['bottom']:
        r = a['r'] + a['size'] * .72
        for i, ch in enumerate(a['txt']):
            t = math.pi + ((n - 1) / 2 - i) * adv / r
            x, y = rc.pol(r, t)
            yield ch, x, y, math.degrees(t) - 180
    else:
        r = a['r']
        for i, ch in enumerate(a['txt']):
            t = (i - (n - 1) / 2) * adv / r
            x, y = rc.pol(r, t)
            yield ch, x, y, math.degrees(t)


def label_svg(variant, dia, px):
    R = dia / 2
    o = [f'<circle cx="0" cy="0" r="{R:g}" fill="#fff"></circle>']
    for it in layout(variant, dia):
        k = it['k']
        if k == 'ring':
            o.append(f'<circle cx="0" cy="0" r="{(it["r0"]+it["r1"])/2:g}" fill="none" stroke="{it["color"]}" stroke-width="{it["r1"]-it["r0"]:g}"></circle>')
        elif k == 'tick':
            a, b = rc.pol(it['r0'], it['t']), rc.pol(it['r1'], it['t'])
            o.append(f'<path d="M{a[0]:.3f} {a[1]:.3f}L{b[0]:.3f} {b[1]:.3f}" stroke="#000" stroke-width="{it["w"]}"></path>')
        elif k == 'arc':
            for ch, x, y, rot in glyphs(it):
                if ch == ' ':
                    continue
                o.append(f'<text transform="translate({x:.3f} {y:.3f}) rotate({rot:.2f})" text-anchor="middle" font-family="JetBrains Mono, monospace" '
                         f'font-weight="700" font-size="{it["size"]:g}" fill="{it["color"]}">{"&#183;" if ch == "·" else ch}</text>')
        elif k == 'code':
            o.append(f'<g transform="scale({it["r"]:g})">{rc.prims_svg(rc.code_prims(it["variant"], it["id"]))}</g>')
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{px:g}" height="{px:g}" viewBox="{-R:g} {-R:g} {dia:g} {dia:g}" role="img" '
            f'aria-label="Round label {dia} mm" style="display:block;flex:none">{"".join(o)}</svg>')


def label_raster(variant, dia, dpi, item_id=None, ss=4):
    """Returns 0/255 dots for the printed area, square of the label diameter."""
    D = int(round(dia / 25.4 * dpi)) * ss
    mm = D / dia
    c = D / 2
    img = np.full((D, D), 255, np.uint8)
    for it in layout(variant, dia):
        k = it['k']
        if k == 'ring':
            rc.draw_prims(img, [('ring', it['r0'] / (dia / 2), it['r1'] / (dia / 2))], c, c, D / 2, 0 if it['color'] == '#000' else 255)
        elif k == 'tick':
            a, b = rc.pol(it['r0'], it['t']), rc.pol(it['r1'], it['t'])
            cv2.line(img, (int(c + a[0] * mm), int(c + a[1] * mm)), (int(c + b[0] * mm), int(c + b[1] * mm)), 0, max(1, int(it['w'] * mm)))
        elif k == 'code':
            rc.draw_prims(img, rc.code_prims(it['variant'], it['id'] if item_id is None else item_id), c, c, it['r'] * mm)
    pil = Image.fromarray(img)
    for it in layout(variant, dia):
        if it['k'] != 'arc':
            continue
        f = ImageFont.truetype(FONT, max(6, int(it['size'] * mm)))
        fill = 0 if it['color'] == '#000' else 255
        for ch, x, y, rot in glyphs(it):
            if ch == ' ':
                continue
            s = int(it['size'] * mm * 2)
            g = Image.new('L', (s, s), 0)
            ImageDraw.Draw(g).text((s / 2, s / 2), ch, font=f, fill=255, anchor='ms')
            g = g.rotate(-rot, resample=Image.BILINEAR, center=(s / 2, s / 2))
            pil.paste(fill, (int(c + x * mm - s / 2), int(c + y * mm - s / 2)), g)
    small = cv2.resize(np.array(pil), (D // ss, D // ss), interpolation=cv2.INTER_AREA)
    return (small > 127).astype(np.uint8) * 255
