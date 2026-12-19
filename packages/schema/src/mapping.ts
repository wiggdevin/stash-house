import type { ItemKind } from "./kinds";

export const PACKET_TYPES = [
  "asset", "bento", "brand", "intro", "shot", "logo", "brand-guidelines",
  "style", "site-template", "site-section", "motion-site", "background", "font-family",
] as const;
export type PacketType = (typeof PACKET_TYPES)[number];
export type LibraryMediaKind = "image" | "video" | "gif";

const PACKET_KIND: Partial<Record<PacketType, ItemKind>> = {
  brand: "design-kit", bento: "design-kit", style: "design-kit", intro: "motion",
  "motion-site": "site-template", "site-section": "site-template", "site-template": "site-template",
  "font-family": "font-family", "brand-guidelines": "brand-guideline",
};

export function kindForLibraryRow(row: { id: string; packetType: PacketType | null; mediaKind: LibraryMediaKind }): ItemKind {
  if (row.packetType === null) return row.id.startsWith("savee-template-") ? "site-template" : row.mediaKind;
  if (row.packetType === "background" || row.packetType === "logo") return row.mediaKind === "image" ? "image" : "motion";
  return PACKET_KIND[row.packetType] ?? row.mediaKind;
}
