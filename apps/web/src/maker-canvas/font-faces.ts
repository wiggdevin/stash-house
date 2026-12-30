import { fontFamilyFor } from "@/maker/node-css";
import { fontFileWeight, mediaUrl, type FontFace, type FontFamilyItem, type StashItem } from "@stash/schema";


export function fontFacesFor(item: StashItem): FontFace[] {
  if (item.kind !== "font-family") return [];
  const payload = (item as FontFamilyItem).payload;
  return (payload.files ?? []).filter((f) => f.media && f.media.root !== "remote").map((f) => ({
    itemId: item.id, family: fontFamilyFor(item.id), url: mediaUrl(f.media),
    weight: fontFileWeight(f, payload.axes),
    style: f.style === "italic" ? ("italic" as const) : ("normal" as const),
  }));
}
