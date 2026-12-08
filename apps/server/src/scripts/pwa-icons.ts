// Renders the PWA icons in apps/web/public/icons from the Burrow mark (apps/web/public/burrow.svg's
// drawing). Run after changing the mark: node apps/server/src/scripts/pwa-icons.ts
import sharp from "sharp";

const out = new URL("../../../web/public/icons/", import.meta.url).pathname;
const BG = "#F4F1EA";
// The mark on a 28-unit grid, without its rounded tile.
const mark = `<path d="M3 23 C3 11, 25 11, 25 23 Z" fill="#E9E3D6" stroke="#1C1B19" stroke-width="2.2"/><path d="M10 23 C10 17, 18 17, 18 23" fill="#1C1B19" stroke="#1C1B19" stroke-width="2.2"/>`;

/** A square icon: full-bleed background, the mark scaled to `scale` of the side and centred. */
function svg(scale: number): string {
  // The mark spans x 3..25, y ~14..23 (centre 14, 19 with the stroke); move that to the middle.
  const s = scale;
  const t = (28 - 28 * s) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" fill="${BG}"/><g transform="translate(${t} ${t - 5 * s}) scale(${s})">${mark}</g></svg>`;
}

const jobs: [string, number, number][] = [
  ["icon-192.png", 192, 0.9],
  ["icon-512.png", 512, 0.9],
  // Maskable: the platform crops to a circle/squircle, keep the mark inside the 80 % safe zone.
  ["maskable-512.png", 512, 0.66],
  ["apple-touch-icon.png", 180, 0.8],
];
for (const [name, size, scale] of jobs)
  await sharp(Buffer.from(svg(scale)), { density: 72 * (size / 28) })
    .resize(size, size)
    .png()
    .toFile(out + name);
console.log("wrote", jobs.map((j) => j[0]).join(", "));
