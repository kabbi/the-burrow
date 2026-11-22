/**
 * One entry point for the scanner: the five round looks (D-041) and Stitch (D-042) behind one
 * call. Round codes and Stitch labels are found differently (a ring vs a rounded-rectangle hole),
 * so each family runs its own finder; the payload is shared.
 */
import type * as CV from "@techstark/opencv-js";
import { decodeRounds, VARIANTS, type Variant } from "./roundcodes.ts";
import { decodeStitch, sizeName, STITCH_SIZES } from "./stitch.ts";

export const LOOKS = [...VARIANTS, "stitch"] as const;
export type Look = (typeof LOOKS)[number];

type Pt = [number, number];
export type Hit = {
  id: number;
  look: Look;
  /** False when it took the alignment search. */
  direct: boolean;
  /** Where it is, in the input image's pixels. */
  outline:
    | { kind: "ellipse"; cx: number; cy: number; d1: number; d2: number; angle: number }
    | { kind: "quad"; pts: Pt[] };
  /** Stitch: the preset it read as. 24×12, 50×24 and 62×29 share a link layout, so this can be off. */
  size?: string;
};

const isRound = (l: Look): l is Variant => l !== "stitch";

/**
 * Read the codes of the given looks in a greyscale (CV_8UC1) image. With `all`, every code found
 * (each ID once); otherwise the first one, round codes before Stitch.
 */
export function scanImage(cv: typeof CV, gray: CV.Mat, looks: readonly Look[], all: boolean): Hit[] {
  const hits: Hit[] = [];
  const round = looks.filter(isRound);
  if (round.length)
    for (const f of decodeRounds(cv, gray, round, all))
      hits.push({ id: f.id, look: f.variant, direct: f.direct, outline: { kind: "ellipse", ...f.ellipse } });
  if (looks.includes("stitch") && (all || !hits.length))
    for (const f of decodeStitch(cv, gray, STITCH_SIZES, all))
      if (!hits.some((h) => h.id === f.id))
        hits.push({
          id: f.id,
          look: "stitch",
          direct: f.direct,
          outline: { kind: "quad", pts: f.quad },
          size: sizeName(f.size),
        });
  return all ? hits : hits.slice(0, 1);
}
