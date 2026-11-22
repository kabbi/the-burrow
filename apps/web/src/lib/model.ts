/** The colour .stl models are drawn in unless the asset says otherwise (`data.color`). */
export const STL_COLOR = "#c9a66b";

export function modelColor(a: { data: Record<string, unknown> }): string | undefined {
  return typeof a.data.color === "string" ? a.data.color : undefined;
}
