/**
 * Label stock (D-045): what the printer is loaded with. Sizes in mm, width across the print head,
 * height along the feed. Add a roll here and give templates its id.
 */
export const MEDIA = [{ id: "50x30", name: "50 × 30 mm", w: 50, h: 30 }] as const;

export type Media = (typeof MEDIA)[number];
export type MediaId = Media["id"];

export const mediaById = (id: string): Media | undefined => MEDIA.find((m) => m.id === id);
