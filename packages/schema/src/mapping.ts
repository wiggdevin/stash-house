import type { ItemKind } from "./kinds";

/** Every packetType in stash-library-data CONTRACT.md (13; `asset` has 0 packets). */
export const PACKET_TYPES = [
  "asset",
  "bento",
  "brand",
  "intro",
  "shot",
  "logo",
  "brand-guidelines",
  "style",
  "site-template",
  "site-section",
  "motion-site",
  "background",
  "font-family",
] as const;
export type PacketType = (typeof PACKET_TYPES)[number];

export function isPacketType(value: unknown): value is PacketType {
  return typeof value === "string" && (PACKET_TYPES as readonly string[]).includes(value);
}

/** library.json `kind` values (the contract allows gif; the data has only image and video). */
export type LibraryMediaKind = "image" | "video" | "gif";

/**
 * The one rule that turns a library row into a stash item kind.
 * It needs the row's media kind as well as the packetType, because 6 `background` packets are stills
 * and 82 `logo` packets are stills. Decisions and reasons: memory/decisions.md D-006.
 *
 * | packetType        | kind                                  |
 * |-------------------|---------------------------------------|
 * | asset, shot       | the row's media kind (image/video/gif)|
 * | brand, bento, style | design-kit                          |
 * | intro             | motion                                |
 * | background, logo  | motion when video, else image          |
 * | motion-site, site-section, site-template | site-template  |
 * | font-family       | font-family                           |
 * | brand-guidelines  | brand-guideline                       |
 * | none, id savee-template-* | site-template (Savee Site Maker captures) |
 * | none              | the row's media kind                  |
 */
export function kindForLibraryRow(row: {
  id: string;
  packetType: PacketType | null;
  mediaKind: LibraryMediaKind;
}): ItemKind {
  const media: ItemKind = row.mediaKind;
  switch (row.packetType) {
    case null:
      return row.id.startsWith("savee-template-") ? "site-template" : media;
    case "asset":
    case "shot":
      return media;
    case "brand":
    case "bento":
    case "style":
      return "design-kit";
    case "intro":
      return "motion";
    case "background":
    case "logo":
      return row.mediaKind === "image" ? "image" : "motion";
    case "motion-site":
    case "site-section":
    case "site-template":
      return "site-template";
    case "font-family":
      return "font-family";
    case "brand-guidelines":
      return "brand-guideline";
  }
}
