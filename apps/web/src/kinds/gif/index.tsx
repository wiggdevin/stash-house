"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { displayUrl, ratioOf } from "../shared/media";
import { CardShell, DetailShell, PosterTile, SheetShell } from "../shared/ui";
import { sheetDetail } from "../shared/view";

/** Card: first frame (cover) until in view, then the animated file. */
export function GifCard({ summary, inView }: CardProps) {
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} chip="Gif" playable="image" />
    </CardShell>
  );
}

export function GifDetail({ item }: DetailProps<"gif">) {
  const p = item.payload;
  const src = displayUrl(p.media, p.poster);
  return (
    <DetailShell kind="gif" title={item.title} label="GIF" media>
      <div className="grid place-items-center">
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg
            data-testid="gif-media"
            src={src}
            alt={item.title}
            width={p.width ?? undefined}
            height={p.height ?? undefined}
            className="block h-auto max-h-[80vh] w-auto max-w-full rounded-grid"
          />
        ) : null}
      </div>
    </DetailShell>
  );
}

/** Sheet: animated when compact or larger; frozen first frame when zoomed out (CANVAS-MODEL 4.4). No view keys. */
export function GifSheet({ item, screenWidth }: SheetProps<"gif">) {
  const p = item.payload;
  const detail = sheetDetail(screenWidth);
  const still = displayUrl(p.poster ?? item.cover?.media ?? null);
  const src = detail === "tiny" && still ? still : displayUrl(p.media, p.poster);
  return (
    <SheetShell kind="gif" title={item.title} detail={detail}>
      <div className="w-full overflow-hidden rounded-grid bg-placeholder" style={{ aspectRatio: ratioOf(p.width, p.height, 1) }}>
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg data-testid="gif-sheet-media" data-frozen={src === still ? "true" : "false"} src={src} alt={item.title} className="h-full w-full object-contain" />
        ) : null}
      </div>
    </SheetShell>
  );
}
