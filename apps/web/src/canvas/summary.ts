import { mediaUrl, type CanvasItemNode, type ItemSummary, type StashItem } from "@stash/schema";

export function summaryFromItem(item: StashItem): ItemSummary {
  const payload = item.payload as Record<string, unknown>;
  const typefaces = Array.isArray(payload.typefaces)
    ? payload.typefaces.flatMap((t) => (typeof (t as { name?: unknown } | null)?.name === "string" ? [(t as { name: string }).name] : []))
    : [];
  const playable = (item.kind === "video" || item.kind === "gif" || item.kind === "motion") && payload.media && typeof payload.media === "object"
    ? (payload.media as ItemSummary["playable"]) : null;
  return {
    id: item.id, kind: item.kind, title: item.title, summary: item.summary, tags: item.tags, colors: item.colors, boards: item.boards, cover: item.cover, playable,
    source: item.provenance.source, sourceUrl: item.provenance.sourceUrl, packetType: item.provenance.packetType, assetCount: item.assets.length, typefaces,
    hasPrompt: item.kind === "prompt" || (typeof payload.prompt === "string" && payload.prompt.length > 0),
    commercialUse: item.rights.commercialUse, origin: item.provenance.origin,
  };
}

export const cacheFromSummary = (s: ItemSummary): CanvasItemNode["cache"] => ({
  title: s.title, cover: s.cover ? mediaUrl(s.cover.media) : null,
  width: s.cover?.width ?? 400, height: s.cover?.height ?? 500,
  ...(s.colors.length ? { colors: s.colors.slice(0, 5) } : {}),
});
export const cacheFromItem = (item: StashItem) => cacheFromSummary(summaryFromItem(item));
