import type { AssetRole } from "@burrow/core/types";

/** What each asset role is called in the interface (also used by the TUI, D-037). */
export const ROLE_LABEL: Record<AssetRole, string> = {
  photo: "Our photo",
  product: "Shop photo",
  icon: "Icon",
  sprite: "2D art",
  cutout: "Cut-out",
  model: "3D model",
  label: "Label",
  other: "Other",
};

/** Opaque photos: the gaps around them take their edge colour (ui/edge.ts). Icons, 2D art, cut-outs
 *  and 3D posters are transparent and sit on the plain background. */
export const isOpaquePhoto = (role: AssetRole) => role === "photo" || role === "product";
