"use client";
import { PreviewImg } from "@/lib/preview-img";
import type { Asset } from "@stash/schema";
import { Badge, Button, FilterChip, FilterRow, Tooltip } from "@/ui";
import { displayUrl, ratioOf } from "./ui";

export const assetStill = (a: Asset): string | null =>
  a.kind === "image" || a.kind === "gif" ? displayUrl(a.media, a.poster) : a.poster ? displayUrl(a.poster) : null;

export function AssetGrid({ assets, limit = 24, testId = "asset-grid", onSelect }: { assets: readonly Asset[]; limit?: number; testId?: string; onSelect?: (index: number) => void }) {
  const shown = assets.map((a, i) => ({ a, i, src: assetStill(a) })).filter((x): x is { a: Asset; i: number; src: string } => x.src !== null).slice(0, limit);
  if (!shown.length) return null;
  return (
    <ul data-testid={testId} className="columns-2 gap-3 md:columns-3 [&>li]:mb-3">
      {shown.map(({ a, i, src }) => {
        const img = <PreviewImg src={src} intrinsicWidth={a.width} sizes="(min-width: 768px) 33vw, 50vw" alt={a.label} loading="lazy" decoding="async" className="block h-auto w-full rounded-grid" style={{ aspectRatio: ratioOf(a.width, a.height, 1) }} />;
        return (
          <li key={`${a.label}-${i}`} className="break-inside-avoid">
            {onSelect ? <Button variant="quiet" data-testid={`${testId}-open-${i}`} aria-label={`Select ${a.label}`} onClick={() => onSelect(i)} className="block w-full rounded-grid p-0">{img}</Button> : img}
          </li>
        );
      })}
    </ul>
  );
}

export function nameFromFile(path: string | null | undefined): string | null {
  if (!path) return null;
  const base = path.split("?")[0]!.split("/").pop() ?? "";
  return base.replace(/(\.[a-z0-9]{2,5})+$/i, "").replace(/[-_.]+/g, " ").trim() || null;
}

export function partNamer(assets: readonly Asset[], typefaces: readonly { name: string }[] = []): (part: string) => string {
  return (part) => {
    const m = /^(\w+)\[(\d+)\]$/.exec(part);
    if (!m) return part.charAt(0).toUpperCase() + part.slice(1);
    const i = Number(m[2]);
    if (m[1] === "typefaces") return typefaces[i]?.name?.trim() || `Typeface ${i + 1}`;
    if (m[1] === "assets") {
      const a = assets[i];
      const label = a?.label?.trim() ?? "";
      if (label && !/\.[a-z0-9]{2,5}$/i.test(label) && !label.includes("/")) {
        const [head, tail] = label.split(/\s+—\s+/);
        return tail && head && head.toLowerCase() === tail.toLowerCase() ? head : label;
      }
      const media = a ? (a.media.root === "remote" ? a.media.url : a.media.path) : null;
      return nameFromFile(label || media) ?? `Asset ${i + 1}`;
    }
    return `${m[1]} ${i + 1}`;
  };
}

// A chip shows about this many letters before it cuts the name.
const CHIP_LETTERS = 28;

export function PartsList({ parts, active, onPick, describe }: { parts: readonly string[]; active?: string | null; onPick?: (part: string | null) => void; describe?: (part: string) => string }) {
  if (!parts.length) return null;
  const names = parts.map((part) => ({ part, label: describe?.(part) ?? part }));
  if (!onPick) {
    return (
      <ul data-testid="kit-parts" className="flex flex-wrap gap-2">
        {names.map(({ part, label }) => <li key={part} data-part={part} className="min-w-0"><Badge title={label} className="block max-w-64 truncate">{label}</Badge></li>)}
      </ul>
    );
  }
  return (
    <div className="-m-1"><FilterRow label="Parts">
      <ul data-testid="kit-parts" className="flex gap-2">
        {names.map(({ part, label }) => {
          const on = active === part;
          const chip = <FilterChip selected={on} data-testid={`kit-part-${part}`} aria-label={`Select part ${label}`} onClick={() => onPick(on ? null : part)}><span className="max-w-56 truncate">{label}</span></FilterChip>;
          return <li key={part} data-part={part}>{label.length > CHIP_LETTERS ? <Tooltip label={label}>{chip}</Tooltip> : chip}</li>;
        })}
      </ul>
    </FilterRow></div>
  );
}
