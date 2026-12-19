"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { PartSnapshotSchema, type Asset, type StashItem, type Swatch, type Typeface } from "@stash/schema";
import { assetStill } from "@/kinds/shared/assets";

type ResolvedPart =
  | { kind: "palette"; swatches: Swatch[] }
  | { kind: "typeface"; face: Typeface }
  | { kind: "asset"; asset: Asset; src: string | null }
  | { kind: "prompt"; text: string };

const PALETTE_BASES = new Set(["palette", "swatches"]);
const PROMPT_BASES = new Set(["prompt", "text", "body"]);

export function resolvePart(item: StashItem, part: string): ResolvedPart | null {
  const payload = (item as { payload?: Record<string, unknown> }).payload ?? {};
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part);
  if (!m) return null;
  const [, base, idx] = m;
  const i = idx === undefined ? -1 : Number(idx);
  if (PALETTE_BASES.has(base!)) {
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
  if (PROMPT_BASES.has(base!)) {
    const text = [payload.prompt, payload.text, payload.body].find((t): t is string => typeof t === "string" && t.trim().length > 0);
    return text ? { kind: "prompt", text } : null;
  }
  return null;
}

export function partSnapshot(item: StashItem, part: string): Record<string, unknown> | null {
  const p = resolvePart(item, part);
  return p?.kind === "palette" ? { palette: p.swatches } : p?.kind === "prompt" ? { prompt: p.text } : null;
}

function embeddedPart(embedded: unknown, part: string): ResolvedPart | null {
  const r = PartSnapshotSchema.safeParse(embedded);
  if (!r.success) return null;
  const base = part.replace(/\[\d+\]$/, "");
  if (PALETTE_BASES.has(base) && "palette" in r.data) return { kind: "palette", swatches: r.data.palette };
  if (PROMPT_BASES.has(base) && "prompt" in r.data) return { kind: "prompt", text: r.data.prompt };
  return null;
}

export function partCaption(item: StashItem | null | undefined, part: string): { kind: string; detail: string } {
  const m = /^(\w+)(?:\[(\d+)\])?$/.exec(part);
  const base = m?.[1] ?? part;
  const n = m?.[2] === undefined ? null : Number(m[2]);
  const resolved = item ? resolvePart(item, part) : null;
  if (PALETTE_BASES.has(base)) return { kind: "Palette", detail: "" };
  if (base === "typefaces") {
    const role = resolved?.kind === "typeface" ? resolved.face.role : null;
    return { kind: "Typeface", detail: role || (n === null ? "" : String(n + 1)) };
  }
  if (base === "assets") {
    const role = resolved?.kind === "asset" ? resolved.asset.role : null;
    return { kind: "Asset", detail: [n === null ? null : String(n + 1), role].filter(Boolean).join(" · ") };
  }
  if (PROMPT_BASES.has(base)) return { kind: "Prompt", detail: "" };
  return { kind: "Part", detail: n === null ? base : `${base} ${n + 1}` };
}

export const partCaptionText = (c: { kind: string; detail: string }) => [c.kind, c.detail].filter(Boolean).join(" ");

export function partRatios(item: StashItem | null | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  item?.assets.forEach((a, i) => {
    if (a.width && a.height) out[`assets[${i}]`] = a.width / a.height;
  });
  return out;
}

const Placeholder = ({ label }: { label: string }) => (
  <div data-part-body="pending" className="grid size-full place-items-center bg-gray-900 p-3 text-center text-sm text-muted-foreground">{label}</div>
);

export function PartBody({ item, part, label, embedded }: { item: StashItem | null | undefined; part: string; label: string; embedded?: unknown }) {
  const p = embeddedPart(embedded, part) ?? (item ? resolvePart(item, part) : null);
  if (!p) return <Placeholder label={label} />;
  if (p.kind === "palette") {
    return (
      <div data-part-body="palette" className="flex size-full">
        {p.swatches.slice(0, 12).map((s, i) => (
          <div key={`${s.hex}-${i}`} className="flex min-w-0 flex-1 flex-col justify-end p-2" style={{ backgroundColor: s.hex }}>
            <span className="truncate rounded-sm bg-black/50 px-1 font-mono text-[10px] text-white">{s.hex.toUpperCase()}</span>
          </div>
        ))}
      </div>
    );
  }
  if (p.kind === "typeface") {
    return (
      <div data-part-body="typeface" className="flex size-full flex-col justify-between bg-gray-900 p-4 pt-9 text-white">
        <span className="text-5xl leading-none" style={{ fontFamily: `"${p.face.name}", ${p.face.substitute ? `"${p.face.substitute}", ` : ""}system-ui` }}>Aa</span>
        <span className="min-w-0">
          <span className="block truncate text-base">{p.face.name}</span>
          {p.face.role ? <span className="block truncate text-xs text-muted-foreground">{p.face.role}</span> : null}
        </span>
      </div>
    );
  }
  if (p.kind === "asset") {
    return p.src ? <ScopedImg data-part-body="asset" src={p.src} alt={p.asset.label} draggable={false} className="size-full bg-gray-950 object-contain" /> : <Placeholder label={label} />;
  }
  return <p data-part-body="prompt" className="size-full overflow-hidden bg-gray-900 p-3 text-xs leading-relaxed whitespace-pre-line text-gray-300">{p.text}</p>;
}
