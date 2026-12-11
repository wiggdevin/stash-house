"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * The body of an exploded part node (canvas audit #3): the part itself, not the parent's cover. Exploding a kit drew
 * 25 copies of the kit card, because the card branch ignored `node.part`. A part draws its palette, one typeface,
 * one asset or the prompt, from the loaded item; until the item loads it draws a neutral tile with the part's name,
 * never the parent's cover.
 */
import { PartSnapshotSchema, type Asset, type StashItem, type Swatch, type Typeface } from "@stash/schema";
import { assetStill } from "@/kinds/shared/assets";

export type ResolvedPart =
  | { kind: "palette"; swatches: Swatch[] }
  | { kind: "typeface"; face: Typeface }
  | { kind: "asset"; asset: Asset; src: string | null }
  | { kind: "prompt"; text: string };

/** What a part name points at in an item ("palette", "prompt", "typefaces[0]", "assets[3]"); null when it is gone. */
export function resolvePart(item: StashItem, part: string): ResolvedPart | null {
  const payload = (item as { payload?: Record<string, unknown> }).payload ?? {};
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part);
  if (!m) return null;
  const [, base, idx] = m;
  const i = idx === undefined ? -1 : Number(idx);
  if (base === "palette" || base === "swatches") {
    const swatches = Array.isArray(payload.palette) ? (payload.palette as Swatch[]) : Array.isArray(payload.swatches) ? (payload.swatches as Swatch[]) : [];
    return swatches.length ? { kind: "palette", swatches } : null;
  }
  if (base === "typefaces") {
    const face = Array.isArray(payload.typefaces) ? (payload.typefaces as Typeface[])[i] : undefined;
    return face ? { kind: "typeface", face } : null;
  }
  if (base === "assets") {
    const asset = item.assets[i];
    return asset ? { kind: "asset", asset, src: assetStill(asset) } : null;
  }
  if (base === "prompt" || base === "text" || base === "body") {
    const text = [payload.prompt, payload.text, payload.body].find((t): t is string => typeof t === "string" && t.trim().length > 0);
    return text ? { kind: "prompt", text } : null;
  }
  return null;
}

const PALETTE_BASES = new Set(["palette", "swatches"]);
const PROMPT_BASES = new Set(["prompt", "text", "body"]);

/**
 * The canvas-owned copy a detached palette or prompt keeps in the node's `embedded` field (canvas audit W07):
 * `{palette: Swatch[]}` or `{prompt: string}`, taken from the item at detach time. Null for other parts.
 */
export function partSnapshot(item: StashItem, part: string): Record<string, unknown> | null {
  const p = resolvePart(item, part);
  if (p?.kind === "palette") return { palette: p.swatches };
  if (p?.kind === "prompt") return { prompt: p.text };
  return null;
}

/** A detached part's own copy, checked (a peer may write anything there); null when there is none or it is malformed. */
export function embeddedPart(embedded: unknown, part: string): ResolvedPart | null {
  // The same bounded schema the detach op and the sync server check (C2 review WARN 5).
  const r = PartSnapshotSchema.safeParse(embedded);
  if (!r.success) return null;
  const base = part.replace(/\[\d+\]$/, "");
  if (PALETTE_BASES.has(base) && "palette" in r.data) return { kind: "palette", swatches: r.data.palette };
  if (PROMPT_BASES.has(base) && "prompt" in r.data) return { kind: "prompt", text: r.data.prompt };
  return null;
}

/**
 * A part's plain caption (review WARN 11): "Palette", "Typeface · Display", "Asset 2 · logo", never the raw
 * "typefaces[0]" / "assets[1]" path. Works before the item loads (from the part name alone).
 */
export function partCaption(item: StashItem | null | undefined, part: string): { kind: string; detail: string } {
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part);
  const base = m?.[1] ?? part;
  const n = m?.[2] === undefined ? null : Number(m[2]);
  const resolved = item ? resolvePart(item, part) : null;
  if (base === "palette" || base === "swatches") return { kind: "Palette", detail: "" };
  if (base === "typefaces") {
    const role = resolved?.kind === "typeface" ? resolved.face.role : null;
    return { kind: "Typeface", detail: role || (n === null ? "" : String(n + 1)) };
  }
  if (base === "assets") {
    const role = resolved?.kind === "asset" ? resolved.asset.role : null;
    return { kind: "Asset", detail: [n === null ? null : String(n + 1), role].filter(Boolean).join(" · ") };
  }
  if (base === "prompt" || base === "text" || base === "body") return { kind: "Prompt", detail: "" };
  return { kind: "Part", detail: n === null ? base : `${base} ${n + 1}` };
}

export const partCaptionText = (c: { kind: string; detail: string }) => [c.kind, c.detail].filter(Boolean).join(" ");

/** Width / height per image part of a loaded item, so exploded assets keep their own ratio (review WARN 11). */
export function partRatios(item: StashItem | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  item?.assets.forEach((a, i) => {
    if (a.width && a.height) out[`assets[${i}]`] = a.width / a.height;
  });
  return out;
}

const Placeholder = ({ label }: { label: string }) => (
  <div data-part-body="pending" className="grid size-full place-items-center bg-gray-900 p-3 text-center text-sm text-muted-foreground">
    {label}
  </div>
);

/**
 * Draws one part. `label` names it for the loading and missing states. A detached part's own copy (`embedded`) is
 * drawn first: it no longer follows the source item (canvas audit W07).
 */
export function PartBody({ item, part, label, embedded }: { item: StashItem | null | undefined; part: string; label: string; embedded?: unknown }) {
  const p = embeddedPart(embedded, part) ?? (item ? resolvePart(item, part) : null);
  if (!p) return <Placeholder label={label} />;
  switch (p.kind) {
    case "palette":
      return (
        <div data-part-body="palette" className="flex size-full">
          {p.swatches.slice(0, 12).map((s, i) => (
            <div key={`${s.hex}-${i}`} className="flex min-w-0 flex-1 flex-col justify-end p-2" style={{ backgroundColor: s.hex }}>
              <span className="truncate rounded-sm bg-black/50 px-1 font-mono text-[10px] text-white">{s.hex.toUpperCase()}</span>
            </div>
          ))}
        </div>
      );
    case "typeface":
      return (
        <div data-part-body="typeface" className="flex size-full flex-col justify-between bg-gray-900 p-4 pt-9 text-white">
          <span className="text-5xl leading-none" style={{ fontFamily: `"${p.face.name}", ${p.face.substitute ? `"${p.face.substitute}", ` : ""}system-ui` }}>
            Aa
          </span>
          <span className="min-w-0">
            <span className="block truncate text-base">{p.face.name}</span>
            {p.face.role ? <span className="block truncate text-xs text-muted-foreground">{p.face.role}</span> : null}
          </span>
        </div>
      );
    case "asset":
      return p.src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <ScopedImg data-part-body="asset" src={p.src} alt={p.asset.label} draggable={false} className="size-full bg-gray-950 object-contain" />
      ) : (
        <Placeholder label={label} />
      );
    case "prompt":
      return (
        <p data-part-body="prompt" className="size-full overflow-hidden bg-gray-900 p-3 text-xs leading-relaxed whitespace-pre-line text-gray-300">
          {p.text}
        </p>
      );
  }
}
