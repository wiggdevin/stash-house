"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { CardShell, chipToggleCls, DetailShell, displayUrl, PosterTile, ratioOf, sheetDetail, SheetShell, viewString, viewWriter } from "../shared/ui";

export const ImageCard = ({ summary, inView }: CardProps) => <CardShell summary={summary}><PosterTile summary={summary} inView={inView} playable="none" /></CardShell>;
const imageSrc = (item: DetailProps<"image">["item"]) => displayUrl(item.payload.media, item.cover?.media ?? null);

export function ImageDetail({ item }: DetailProps<"image">) {
  const src = imageSrc(item);
  return (
    <DetailShell kind="image" title={item.title} label="Image" media>
      <div className="grid place-items-center">
        {src ? <ScopedImg data-testid="image-media" src={src} alt={item.title} width={item.payload.width ?? undefined} height={item.payload.height ?? undefined} className="block h-auto max-h-[80vh] w-auto max-w-full rounded-grid object-contain" /> : <p className="text-sm text-muted-foreground">No preview for this image.</p>}
      </div>
    </DetailShell>
  );
}

const CROPS = ["free", "1:1", "4:5", "16:9"] as const;
const CROP_RATIO: Record<(typeof CROPS)[number], number | null> = { free: null, "1:1": 1, "4:5": 4 / 5, "16:9": 16 / 9 };

export function ImageSheet({ item, node, screenWidth, onViewChange }: SheetProps<"image">) {
  const detail = sheetDetail(screenWidth), set = viewWriter("image", onViewChange), raw = viewString(node, "viewCrop", "free");
  const crop = (CROPS as readonly string[]).includes(raw) ? (raw as (typeof CROPS)[number]) : "free";
  const src = imageSrc(item);
  return (
    <SheetShell kind="image" title={item.title} detail={detail}>
      <div className="relative min-h-0 w-full overflow-hidden rounded-grid bg-placeholder" style={{ aspectRatio: CROP_RATIO[crop] ?? ratioOf(item.payload.width, item.payload.height) }}>
        {src && <ScopedImg data-testid="image-sheet-media" src={src} alt={item.title} className={cn("h-full w-full", crop === "free" ? "object-contain" : "object-cover")} />}
      </div>
      {detail === "full" && (
        <div role="group" aria-label="Crop" className="flex flex-wrap gap-1.5">
          {CROPS.map((c) => <button key={c} type="button" data-testid={`image-crop-${c}`} aria-label={`Crop ${c}`} aria-pressed={crop === c} onClick={() => set("viewCrop", c)} className={chipToggleCls(crop === c)}>{c}</button>)}
        </div>
      )}
      {detail === "full" && item.colors.length > 0 && (
        <div className="flex gap-1.5" aria-label="Dominant colours">{item.colors.slice(0, 8).map((c) => <span key={c} title={c} className="h-5 w-5 rounded-full border border-white/10" style={{ backgroundColor: c }} />)}</div>
      )}
    </SheetShell>
  );
}
