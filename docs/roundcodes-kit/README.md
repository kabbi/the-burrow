# Burrow round codes: reference kit

- `burrowcodes.py` Reed-Solomon GF(16), payload packing, LFSR whitening (`encode_short`, `decode_short`).
- `roundcodes.py` the five round variants: geometry (`code_prims`), SVG (`prims_svg`), raster (`draw_prims`) and the reference decoder (`decode(gray, variant)`).
- `roundlabels.py` the round label layouts used on the canvas (text rings, ticks, bands).
- `roundbench.py` simulated phone-photo bench: `python3 roundbench.py 100 12,24 300`.
- `test_vectors.json` IDs with codeword nibbles, raw bits and drawn (whitened) bits.
- `renders/` ideal 300 dpi label rasters (1 px = 1 printer dot).
- `photos/` simulated phone photos; `expected.json` lists the true ID for each.

Requires Python 3, numpy, opencv-python, Pillow.
Quick check: `python3 -c "import cv2, roundcodes as rc; print(rc.decode(cv2.imread('photos/porthole_0.jpg', 0), 'porthole'))"`

## v2: Stitch (code in the label border)

- `bordercodes.py` Stitch (and Morse) encoder, label rendering and reference decoder: `decode(gray, 'stitch', (36, 12))`.
- `experimental.py` shape helpers used by `bordercodes.py` (needs scipy).
- `stitch/renders/` ideal 300 dpi rasters of B-0334 at every preset size.
- `stitch/photos/` 15 simulated phone photos; `expected.json` gives the true ID, label size and print dpi.
