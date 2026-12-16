"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/** Asset grid and parts list for composite kinds (owner: B). Videos and svgs show their poster; never raw svg. */
import type { Asset } from "@stash/schema";
import { cn } from "@/lib/cn";
import { displayUrl, ratioOf } from "./media";

/** Still image URL for an asset: poster for video and svg, the file for images and gifs, else null. */
export function assetStill(a: Asset): string | null {
  if (a.kind === "video" || a.kind === "svg") return a.poster ? displayUrl(a.poster) : null;
  if (a.kind === "image" || a.kind === "gif") return displayUrl(a.media, a.poster);
  return a.poster ? displayUrl(a.poster) : null;
}

export function AssetGrid({ assets, limit = 24, testId = "asset-grid", onSelect }: {
  assets: readonly Asset[];
  limit?: number;
  testId?: string;
  /** Selects asset `index` as the item's part (marks it in the Parts list); it opens no view of its own. */
  onSelect?: (index: number) => void;
}) {
  const shown = assets.map((a, i) => ({ a, i })).filter(({ a }) => assetStill(a) !== null).slice(0, limit);
  if (shown.length === 0) return null;
  return (
    <ul data-testid={testId} className="columns-2 gap-3 md:columns-3 [&>li]:mb-3">
      {shown.map(({ a, i }) => {
        const src = assetStill(a)!;
        const img = (
          // eslint-disable-next-line @next/next/no-img-element
          <ScopedImg
            src={src}
            alt={a.label}
            loading="lazy"
            decoding="async"
            className="block h-auto w-full rounded-grid"
            style={{ aspectRatio: ratioOf(a.width, a.height, 1) }}
          />
        );
        return (
          <li key={`${a.label}-${i}`} className="break-inside-avoid">
            {onSelect ? (
              <button type="button" data-testid={`${testId}-open-${i}`} aria-label={`Select ${a.label}`} onClick={() => onSelect(i)} className="block w-full">
                {img}
              </button>
            ) : (
              img
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** "brand/assets/06-hero_shot.jpg" -> "06 hero shot": a name from a file path, or null when nothing is left. */
export function nameFromFile(path: string | null | undefined): string | null {
  if (!path) return null;
  const base = path.split("?")[0]!.split("/").pop() ?? "";
  const stem = base.replace(/(\.[a-z0-9]{2,5})+$/i, "").replace(/[-_.]+/g, " ").trim();
  return stem || null;
}

function looksLikeFile(label: string): boolean {
  return /\.[a-z0-9]{2,5}$/i.test(label.trim()) || label.includes("/");
}

/**
 * Names for packet parts, from the data only (never invented): asset labels ("Steel Coils — Product
 * Photography"; a repeated "Symbol — Symbol" shows once), else the asset's file name, else "Asset n";
 * typeface names; "Palette" and "Prompt".
 */
export function partNamer(assets: readonly Asset[], typefaces: readonly { name: string }[] = []): (part: string) => string {
  return (part) => {
    const m = /^(\w+)\[(\d+)\]$/.exec(part);
    if (!m) return part.charAt(0).toUpperCase() + part.slice(1);
    const i = Number(m[2]);
    if (m[1] === "typefaces") return typefaces[i]?.name?.trim() || `Typeface ${i + 1}`;
    if (m[1] === "assets") {
      const a = assets[i];
      const label = a?.label?.trim() ?? "";
      if (label && !looksLikeFile(label)) {
        const [head, tail] = label.split(/\s+—\s+/);
        return tail && head && head.toLowerCase() === tail.toLowerCase() ? head : label;
      }
      const media = a ? (a.media.root === "remote" ? a.media.url : a.media.path) : null;
      return nameFromFile(label || media) ?? `Asset ${i + 1}`;
    }
    return `${m[1]} ${i + 1}`;
  };
}

/** Explode-ready parts list ("palette", "typefaces[0]", "assets[3]"). With onPick set, a chip selects its part (aria-pressed). */
export function PartsList({ parts, active, onPick, describe }: {
  parts: readonly string[];
  active?: string | null;
  onPick?: (part: string | null) => void;
  describe?: (part: string) => string;
}) {
  if (parts.length === 0) return null;
  return (
    <ul data-testid="kit-parts" className="flex flex-wrap gap-1.5">
      {parts.map((part) => {
        const label = describe?.(part) ?? part;
        const on = active === part;
        return (
          <li key={part} data-part={part}>
            {onPick ? (
              <button
                type="button"
                data-testid={`kit-part-${part}`}
                aria-label={`Select part ${label}`}
                title={label}
                aria-pressed={on}
                onClick={() => onPick(on ? null : part)}
                className={cn(
                  "inline-block h-7 max-w-[16rem] truncate rounded-md border align-top leading-[26px] px-2.5 text-[12px] font-medium transition-colors duration-over",
                  on ? "border-gray-400 bg-gray-700 text-white" : "border-gray-700 bg-gray-800 text-gray-300 hover:text-white",
                )}
              >
                {label}
              </button>
            ) : (
              <span title={label} className="inline-block h-7 max-w-[16rem] truncate rounded-md border align-top leading-[26px] border-gray-700 bg-gray-800 px-2.5 text-[12px] font-medium text-gray-300">
                {label}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
