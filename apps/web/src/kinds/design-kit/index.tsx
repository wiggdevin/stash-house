"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
import { kitRoles } from "@stash/maker/brand";
import { contrast } from "@stash/maker/color";
import type { StashItem } from "@stash/schema";
import { z } from "zod";
import type { CardProps, DetailProps, SheetProps } from "@/contracts";
import { cssFamily } from "@/maker/node-css";
import { AssetGrid, PartsList, partNamer } from "../shared/assets";
import { Player } from "../shared/player";
import { CopyButton, DetailShell, displayUrl, KindCard, KitSections, MetaList, Section, sheetDetail, SheetShell, Swatches, SwatchStrip, TileFooter } from "../shared/ui";

const VARIANT = { "style-system": "Style system", identity: "Identity", bento: "Bento", collection: "Collection" } as const;
const MadeSpecSchema = z.object({
  kind: z.literal("brand-kit"), radius: z.number().min(0).max(64),
  ramp: z.array(z.object({ name: z.string().max(20), size: z.number().min(4).max(400), lineHeight: z.number().min(0.5).max(4), tracking: z.number().min(-1).max(2) })).max(12),
  voice: z.array(z.string().max(40)).max(8),
});
const RAMP_SHOWN = ["display", "4xl", "3xl", "2xl", "xl", "lg", "base", "sm"];

function KitSpecimen({ title, payload }: { title: string; payload: Extract<StashItem, { kind: "design-kit" }>["payload"] }) {
  if (payload.palette.length < 2) return null;
  const roles = kitRoles(payload.palette), parsed = MadeSpecSchema.safeParse(payload.spec), made = parsed.success ? parsed.data : null;
  const face = (role: string) => payload.typefaces.find((t) => t.role === role)?.name ?? payload.typefaces[0]?.name ?? "Inter Variable";
  const display = cssFamily(face("display")), text = cssFamily(face("text")), radius = made?.radius ?? 12;
  const ramp = made ? RAMP_SHOWN.flatMap((n) => made.ramp.filter((r) => r.name === n)).slice(0, 6) : [];
  const accentGrade = roles.accent ? contrast(roles.accent, roles.canvas) : null;
  return (
    <Section title="Specimen" testId="kit-specimen">
      <div data-testid="kit-specimen-ground" data-canvas={roles.canvas} style={{ background: roles.canvas, color: roles.ink, borderRadius: 16 }} className="overflow-hidden p-6 shadow-[inset_0_0_0_1px_rgba(255,255,255,.06)]">
        <p style={{ color: roles.secondaryInk, fontFamily: text }} className="text-[11px] font-medium tracking-[.08em] uppercase">{made ? "Brand kit" : "Design kit"}</p>
        <p style={{ fontFamily: display }} className="mt-2 line-clamp-2 text-[34px] leading-[1.05] font-bold tracking-[-.02em]">{title}</p>
        {made?.voice.length ? <p data-testid="kit-specimen-voice" style={{ color: roles.secondaryInk, fontFamily: text }} className="mt-2 text-[15px]">{made.voice.join(" · ")}</p> : null}
        <div style={{ background: roles.surface, borderRadius: radius, borderColor: roles.rule }} className="mt-5 border p-4">
          <p style={{ fontFamily: text }} className="text-[15px] leading-[1.5]">The quick brown fox jumps over the lazy dog.</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {roles.accent && <span data-testid="kit-specimen-button" style={{ background: roles.accent, color: roles.onAccent, borderRadius: radius, fontFamily: text }} className="px-4 py-2 text-[14px] font-semibold">Primary action</span>}
            <span style={{ color: roles.ink, borderColor: roles.rule, borderRadius: radius, fontFamily: text }} className="border px-4 py-2 text-[14px] font-medium">Secondary</span>
            {accentGrade !== null && <span style={{ color: roles.secondaryInk }} className="text-[12px] tabular-nums">Accent {accentGrade.toFixed(1)}:1 {roles.accentReadable ? "· text safe" : "· fill only"}</span>}
          </div>
        </div>
        {ramp.length > 0 && (
          <ol data-testid="kit-specimen-ramp" className="mt-5 space-y-2">
            {ramp.map((r) => (
              <li key={r.name} className="flex items-baseline gap-3">
                <span style={{ color: roles.secondaryInk }} className="w-16 shrink-0 font-mono text-[11px]">{r.name} {r.size}</span>
                <span style={{ fontFamily: r.size >= 24 ? display : text, fontSize: Math.min(r.size, 56), lineHeight: r.lineHeight, letterSpacing: `${r.tracking}em`, fontWeight: r.size >= 24 ? 700 : 400 }} className="min-w-0 truncate">Make it clear</span>
              </li>
            ))}
          </ol>
        )}
      </div>
      {(roles.canvasFallback || roles.inkFallback) && <p className="mt-2 text-xs text-muted-foreground">Some kit colours fall short of 4.5:1, so the specimen uses a readable fallback.</p>}
    </Section>
  );
}

export function DesignKitCard({ summary, size, inView }: CardProps) {
  const type = summary.typefaces.slice(0, 2).join(" · ");
  return <KindCard summary={summary} size={size} inView={inView} label="Design kit" chip={summary.playable ? "Kit" : null} playable="video" meta={type || null} textChildren={<SwatchStrip colors={summary.colors} className="h-6 rounded-sm" />} posterChildren={summary.colors.length > 0 ? <TileFooter><SwatchStrip colors={summary.colors} /></TileFooter> : null} afterPoster={type ? <figcaption className="sr-only">{type}</figcaption> : null} />;
}

export function DesignKitDetail({ item, part, onPartChange }: DetailProps<"design-kit">) {
  const p = item.payload, filmSrc = p.film ? displayUrl(p.film.media) : null;
  return (
    <DetailShell kind="design-kit" title={item.title} summary={item.summary} label={`Design kit · ${VARIANT[p.variant]}`}>
      <KitSpecimen title={item.title} payload={p} />
      <Section title="Parts" testId="kit-parts-section">
        <p className="text-xs text-muted-foreground">{item.canvas.explodable ? "Explodes into these parts on the canvas." : "Parts of this kit."}</p>
        <PartsList parts={item.canvas.parts} active={part ?? null} onPick={onPartChange} describe={partNamer(item.assets, p.typefaces)} />
      </Section>
      {filmSrc && <Section title="Film" testId="kit-film"><Player src={filmSrc} poster={displayUrl(item.cover?.media ?? null)} title={`${item.title} film`} chapters={p.chapters} defaultLoop={false} defaultMuted testIdPrefix="kit-film-player" /></Section>}
      <KitSections prefix="kit" palette={p.palette} typefaces={p.typefaces} />
      {p.tokens.length > 0 && (
        <Section title="Tokens" testId="kit-tokens">
          <ul className="divide-y divide-gray-800 rounded-grid bg-gray-900 font-mono text-xs">
            {p.tokens.map((t, i) => <li key={`${t.token}-${i}`} className="flex items-center gap-4 px-4 py-2"><span className="min-w-0 flex-1 truncate text-gray-300">{t.token}</span><span className="min-w-0 flex-1 truncate text-white">{t.value}</span><CopyButton text={`${t.token}: ${t.value}`} label={`Copy token ${t.token}`} testId={`kit-token-copy-${i}`} /></li>)}
          </ul>
        </Section>
      )}
      {p.members.length > 0 && <Section title="Members" testId="kit-members"><MetaList rows={p.members.map((m, i) => [`${m.role} ${i + 1}`, `${m.ref.itemId}${m.ref.part ? ` · ${m.ref.part}` : ""}${m.note ? ` — ${m.note}` : ""}`])} /></Section>}
      {item.assets.length > 0 && <Section title={`Assets (${item.assets.length})`} testId="kit-assets"><AssetGrid assets={item.assets} testId="kit-asset-grid" onSelect={onPartChange ? (i) => onPartChange(`assets[${i}]`) : undefined} /></Section>}
    </DetailShell>
  );
}

export function DesignKitSheet({ item, screenWidth }: SheetProps<"design-kit">) {
  const p = item.payload, detail = sheetDetail(screenWidth), cover = displayUrl(item.cover?.media ?? null);
  return (
    <SheetShell kind="design-kit" title={item.title} detail={detail}>
      {cover && <ScopedImg data-testid="kit-sheet-cover" src={cover} alt={item.title} className="min-h-0 w-full flex-1 rounded-grid object-cover" />}
      <SwatchStrip colors={p.palette.map((s) => s.hex)} className="h-4 rounded-sm" />
      {detail !== "tiny" && p.typefaces.length > 0 && <p className="truncate text-xs text-muted-foreground">{p.typefaces.map((t) => t.name).join(" · ")}</p>}
      {detail === "full" && <><Swatches swatches={p.palette.slice(0, 8)} testIdPrefix="kit-sheet-swatch" compact /><PartsList parts={item.canvas.parts} describe={partNamer(item.assets, p.typefaces)} /></>}
    </SheetShell>
  );
}
