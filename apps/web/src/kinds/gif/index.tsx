"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { CardShell, DetailShell, displayUrl, PosterTile, ratioOf, sheetDetail, SheetShell } from "../shared/ui";

export const GifCard = ({ summary, inView }: CardProps) => <CardShell summary={summary}><PosterTile summary={summary} inView={inView} chip="GIF" playable="image" /></CardShell>;

export function GifDetail({ item }: DetailProps<"gif">) {
  const p = item.payload, src = displayUrl(p.media, p.poster);
  return (
    <DetailShell kind="gif" title={item.title} label="GIF" media>
      <div className="grid place-items-center">
        {src && <ScopedImg data-testid="gif-media" src={src} alt={item.title} width={p.width ?? undefined} height={p.height ?? undefined} className="block h-auto max-h-[80vh] w-auto max-w-full rounded-grid" />}
      </div>
    </DetailShell>
  );
}

export function GifSheet({ item, screenWidth }: SheetProps<"gif">) {
  const p = item.payload, detail = sheetDetail(screenWidth);
  const still = displayUrl(p.poster ?? item.cover?.media ?? null);
  const src = detail === "tiny" && still ? still : displayUrl(p.media, p.poster);
  return (
    <SheetShell kind="gif" title={item.title} detail={detail}>
      <div className="w-full overflow-hidden rounded-grid bg-placeholder" style={{ aspectRatio: ratioOf(p.width, p.height, 1) }}>
        {src && <ScopedImg data-testid="gif-sheet-media" data-frozen={src === still ? "true" : "false"} src={src} alt={item.title} className="h-full w-full object-contain" />}
      </div>
    </SheetShell>
  );
}
