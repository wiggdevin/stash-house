"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cn } from "@/lib/cn";
import { displayUrl, ratioOf } from "../shared/media";
import { CardShell, DetailShell, PosterTile, SheetShell } from "../shared/ui";
import { sheetDetail, viewString, viewWriter } from "../shared/view";

export function ImageCard({ summary, inView }: CardProps) {
  return (
    <CardShell summary={summary}>
      <PosterTile summary={summary} inView={inView} playable="none" />
    </CardShell>
  );
}

function imageSrc(item: DetailProps<"image">["item"]): string | null {
  return displayUrl(item.payload.media, item.cover?.media ?? null);
}

export function ImageDetail({ item }: DetailProps<"image">) {
  const src = imageSrc(item);
  return (
    <DetailShell kind="image" title={item.title} label="Image" media>
      <div className="grid place-items-center">
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg
            data-testid="image-media"
            src={src}
            alt={item.title}
            width={item.payload.width ?? undefined}
            height={item.payload.height ?? undefined}
            className="block h-auto max-h-[80vh] w-auto max-w-full rounded-grid object-contain"
          />
        ) : (
          <p className="text-sm text-muted-foreground">No preview for this image.</p>
        )}
      </div>
    </DetailShell>
  );
}

export const CROPS = ["free", "1:1", "4:5", "16:9"] as const;
const CROP_RATIO: Record<(typeof CROPS)[number], number | null> = { free: null, "1:1": 1, "4:5": 4 / 5, "16:9": 16 / 9 };

export function ImageSheet({ item, node, screenWidth, onViewChange }: SheetProps<"image">) {
  const detail = sheetDetail(screenWidth);
  const set = viewWriter("image", onViewChange);
  const raw = viewString(node, "viewCrop", "free");
  const crop = (CROPS as readonly string[]).includes(raw) ? (raw as (typeof CROPS)[number]) : "free";
  const src = imageSrc(item);
  const ratio = CROP_RATIO[crop] ?? ratioOf(item.payload.width, item.payload.height);
  return (
    <SheetShell kind="image" title={item.title} detail={detail}>
      <div className="relative min-h-0 w-full overflow-hidden rounded-grid bg-placeholder" style={{ aspectRatio: ratio }}>
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg data-testid="image-sheet-media" src={src} alt={item.title} className={cn("h-full w-full", crop === "free" ? "object-contain" : "object-cover")} />
        ) : null}
      </div>
      {detail === "full" ? (
        <div role="group" aria-label="Crop" className="flex flex-wrap gap-1.5">
          {CROPS.map((c) => (
            <button
              key={c}
              type="button"
              data-testid={`image-crop-${c}`}
              aria-label={`Crop ${c}`}
              aria-pressed={crop === c}
              onClick={() => set("viewCrop", c)}
              className={cn(
                "inline-flex h-7 items-center rounded-md border px-2.5 text-[12px] font-medium",
                crop === c ? "border-gray-400 bg-gray-700 text-white" : "border-gray-700 bg-gray-800 text-gray-300",
              )}
            >
              {c}
            </button>
          ))}
        </div>
      ) : null}
      {detail === "full" && item.colors.length > 0 ? (
        <div className="flex gap-1.5" aria-label="Dominant colours">
          {item.colors.slice(0, 8).map((c) => (
            <span key={c} title={c} className="h-5 w-5 rounded-full border border-white/10" style={{ backgroundColor: c }} />
          ))}
        </div>
      ) : null}
    </SheetShell>
  );
}
