"use client";
import { designMd, isLocalImage, roleHex, roleName, tokensCss, typefaceFor, type FontOption } from "@stash/maker/brand";
import { contrast } from "@stash/maker/color";
import { BRAND_ROLES, type BrandKitSpec, type BrandRole, type BrandSwatch, type BrandTypeface, type ItemSummary, type PickRole } from "@stash/schema";
import { Download, FileCheck2, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { useItemTitles } from "../brand/data";
import { TYPE_RATIOS } from "../brand/read";
import { Button, EmptyState, Group, Notes, NumberField, PanelShell, PickChip, SelectField, TextField } from "../brand/ui";
import { useBrandKit } from "../brand/use-brand-kit";
import { addPick, usePicks } from "../picks";
import type { MakerPanel, MakerPanelProps } from "../types";

const HEX = /^#[0-9a-f]{6}$/i;
const cleanText = (v: string) => v.replace(/[<>{}`;\\\n\r]/g, "").slice(0, 40);
const cleanVoice = (v: string) => v.split(",").map((w) => cleanText(w).trim()).filter(Boolean).slice(0, 8);
const fileBase = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "brand-kit";
const downloadText = (name: string, text: string, type = "text/plain") => {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 0);
};
const fontOptions = (fonts: readonly FontOption[], cur: BrandTypeface) => [
  ...(!cur.fontItemId || !fonts.some((f) => f.itemId === cur.fontItemId) ? [{ value: `family:${cur.family}`, label: cur.family }] : []),
  ...fonts.map((f) => ({ value: f.itemId, label: f.family })),
];
function setFace(spec: BrandKitSpec, role: "display" | "text", value: string, fonts: readonly FontOption[]): BrandTypeface[] {
  const f = fonts.find((x) => x.itemId === value), now = typefaceFor(spec.typefaces, role), next: BrandTypeface = f ? { ...now, role, family: f.family, fontItemId: f.itemId } : now;
  const rest = spec.typefaces.filter((t) => t.role !== role);
  return role === "display" ? [next, ...rest] : [...rest.filter((t) => t.role === "display"), next, ...rest.filter((t) => t.role === "mono")];
}

function PaletteEditor({ palette, onChange }: { palette: readonly BrandSwatch[]; onChange: (next: BrandSwatch[]) => void }) {
  const [selected, setSelected] = useState(0), [copied, setCopied] = useState<string | null>(null);
  const [draftHex, setDraftHex] = useState<string | null>(null), [draftName, setDraftName] = useState<string | null>(null);
  const i = Math.min(selected, palette.length - 1), s = palette[i];
  const set = (patch: Partial<BrandSwatch>) => onChange(palette.map((w, j) => (j === i ? { ...w, ...patch } : w)));
  const pick = async (j: number) => {
    setSelected(j); setDraftHex(null); setDraftName(null);
    const hex = palette[j]!.hex;
    if (await (navigator.clipboard?.writeText(hex).then(() => true, () => false) ?? Promise.resolve(false))) {
      setCopied(hex); setTimeout(() => setCopied((c) => (c === hex ? null : c)), 1400);
    }
  };
  const bgLike = s?.role === "background" || s?.role === "surface";
  const ratio = s ? contrast(s.hex, bgLike ? roleHex(palette, "text", "#000000") : roleHex(palette, "background", "#ffffff")) : 0;
  const grade = ratio >= 4.5 ? "AA" : ratio >= 3 ? "AA large" : "Fill only";
  return (
    <div>
      <div role="listbox" aria-label="Palette swatches" data-testid="brand-palette" className="grid grid-cols-8 gap-1.5">
        {palette.map((w, j) => (
          <button key={`${j}-${w.hex}`} type="button" role="option" aria-selected={j === i} aria-label={`${w.name}, ${roleName(w.role)}, ${w.hex}. Click to copy`} data-testid={`brand-swatch-${j}`} onClick={() => void pick(j)} style={{ background: w.hex }}
            className={cn("aspect-square w-full max-w-[29px] rounded-[16px] shadow-[inset_0_0_0_1px_rgba(255,255,255,.08)] transition-[transform,box-shadow] duration-200 ease-[cubic-bezier(.25,.25,0,1)] hover:scale-110 hover:shadow-lg focus-visible:outline-none", j === i && "ring-2 ring-[#fdfdfd] ring-offset-2 ring-offset-[#151515]")} />
        ))}
        {palette.length < 12 && (
          <button type="button" aria-label="Add a swatch" data-testid="brand-swatch-add" onClick={() => { onChange([...palette, { name: "Accent", hex: s?.hex ?? "#888888", role: "accent" }]); setSelected(palette.length); }}
            className="grid aspect-square w-full max-w-[29px] place-items-center rounded-[16px] border border-dashed border-[#2f2f2f] text-[#a3a3a3] transition-colors duration-100 hover:text-[#fdfdfd]"><Plus aria-hidden className="size-3.5" /></button>
        )}
      </div>
      <p role="status" aria-live="polite" data-testid="brand-swatch-copied" className="mt-1 h-4 text-[12px] leading-4 text-[#a3a3a3]">{copied ? `Copied ${copied}` : ""}</p>
      {s && (
        <div data-testid="brand-swatch-editor" className="mt-1 rounded-[16px] bg-white/[.04] p-2.5">
          <div className="flex items-center gap-2">
            <input type="color" aria-label={`Colour of ${s.name}`} data-testid="brand-swatch-color" value={s.hex} onChange={(e) => set({ hex: e.target.value.toLowerCase() })} className="size-[34px] shrink-0 cursor-pointer rounded-[10px] border border-[#2f2f2f] bg-transparent p-0.5" />
            <input aria-label={`Hex of ${s.name}`} data-testid="brand-swatch-hex" value={draftHex ?? s.hex} maxLength={7} spellCheck={false} onBlur={() => setDraftHex(null)}
              onChange={(e) => { const v = e.target.value.trim(); setDraftHex(v); const hex = v.startsWith("#") ? v : `#${v}`; if (HEX.test(hex)) set({ hex: hex.toLowerCase() }); }}
              className={cn("h-[34px] w-[92px] rounded-[10px] border bg-[#0e0e0e] px-2 font-mono text-[14px] text-[#fdfdfd] focus:outline-none", draftHex !== null && !HEX.test(draftHex.startsWith("#") ? draftHex : `#${draftHex}`) ? "border-[#f87171]" : "border-[#2f2f2f] focus:border-[#737373]")} />
            <input aria-label="Swatch name" data-testid="brand-swatch-name" value={draftName ?? s.name} maxLength={40} onBlur={() => setDraftName(null)}
              onChange={(e) => { const v = cleanText(e.target.value); setDraftName(v); if (v.trim()) set({ name: v }); }}
              className="h-[34px] min-w-0 flex-1 rounded-[10px] border border-[#2f2f2f] bg-[#0e0e0e] px-2 text-[14px] text-[#fdfdfd] focus:border-[#737373] focus:outline-none" />
            <button type="button" aria-label={`Remove ${s.name}`} data-testid="brand-swatch-remove" disabled={palette.length <= 2} onClick={() => { onChange(palette.filter((_, j) => j !== i)); setSelected(Math.max(0, i - 1)); }}
              className="grid size-[34px] shrink-0 place-items-center rounded-full text-[#a3a3a3] transition-colors duration-100 hover:bg-white/[.06] hover:text-[#fdfdfd] disabled:opacity-30"><Trash2 aria-hidden className="size-4" /></button>
          </div>
          <div className="mt-1.5 flex items-center gap-2">
            <div className="min-w-0 flex-1"><SelectField testId="brand-swatch-role" label="Role" value={s.role} options={BRAND_ROLES.map((r) => ({ value: r, label: roleName(r as BrandRole) }))} onChange={(v) => set({ role: v as BrandRole })} /></div>
            <span data-testid="brand-swatch-aa" data-grade={grade} title={bgLike ? "Contrast with the text colour" : "Contrast on the background"}
              className={cn("shrink-0 rounded-full px-2 py-0.5 text-[12px] leading-4 font-medium tabular-nums", grade === "AA" ? "bg-[#fdfdfd] text-[#0e0e0e]" : grade === "AA large" ? "border border-[#2f2f2f] text-[#d4d4d4]" : "border border-[#7f1d1d] text-[#fca5a5]")}>{ratio.toFixed(1)}:1 {grade}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function BrandKitPanel({ canvasId, doc, frame }: MakerPanelProps) {
  const picks = usePicks(canvasId), titles = useItemTitles(picks.map((p) => p.itemId)), kit = useBrandKit({ doc, canvasId, frame }), { spec } = kit;
  const [collapsed, setCollapsed] = useState(false), [name, setName] = useState(spec?.name ?? (frame.name.trim() || "Brand kit"));
  const specVoice = (spec?.voice ?? []).join(", "), [voice, setVoice] = useState(specVoice), [off, setOff] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setVoice((v) => (cleanVoice(v).join(", ") === specVoice ? v : specVoice)), [specVoice]);
  const active = useMemo(() => picks.filter((p) => !off.has(p.itemId)), [picks, off]);
  const display = spec ? typefaceFor(spec.typefaces, "display") : null, text = spec ? typefaceFor(spec.typefaces, "text") : null;
  const build = () => void kit.build(name.trim() || "Brand kit", active);
  const receive = (role: PickRole) => (items: ItemSummary[]) => {
    if (role === "component" && !items.every(isLocalImage)) return "Drop local images for logos.";
    items.forEach((item) => addPick(canvasId, { itemId: item.id, part: null, role }));
    setOff((prev) => { const next = new Set(prev); items.forEach((i) => next.delete(i.id)); return next; });
  };
  return (
    <PanelShell testId="maker-panel-brand-kit" title="Brand kit" subtitle={spec ? spec.name : "Palette, type and components from your picks"} collapsed={collapsed} onCollapsedChange={setCollapsed}>
      <ItemDrop label="Brand sources" onItems={receive("background")}>
        <Group label="Sources" aside={<span className="text-xs text-muted-foreground">{active.length} of {picks.length}</span>}>
          {picks.length ? (
            <div className="flex flex-wrap gap-1.5" data-testid="brand-picks">
              {picks.map((p) => <PickChip key={`${p.itemId}:${p.part ?? ""}`} testId={`brand-pick-${p.itemId}`} title={titles.get(p.itemId) ?? "Loading…"} role={p.role} pressed={!off.has(p.itemId)} onClick={() => setOff((s) => { const n = new Set(s); n.has(p.itemId) ? n.delete(p.itemId) : n.add(p.itemId); return n; })} />)}
            </div>
          ) : <EmptyState testId="brand-empty" title={spec ? "No picks in the tray" : "Pick what the brand looks like"}>Drop references here for colour and type, or build a neutral kit.</EmptyState>}
          <ItemDrop label="Brand logos" onItems={receive("component")}><div className="mt-2 rounded-[10px] border border-dashed border-gray-700 p-2 text-center text-xs text-muted-foreground">Drop logos here</div></ItemDrop>
          <div className="mt-3"><TextField testId="brand-name" label="Kit name" value={name} maxLength={120} onChange={setName} onEnter={build} /></div>
          <div className="mt-1 flex gap-2"><Button testId="brand-build" onClick={build} busy={kit.busy === "build"} disabled={!!kit.busy}>{spec ? "Rebuild from picks" : "Build kit"}</Button></div>
          <Notes testId="brand-notes" notes={kit.notes} />
          <Notes testId="brand-error" notes={kit.error ? [kit.error] : []} tone="error" />
        </Group>
      </ItemDrop>
      {spec && display && text && (
        <>
          <Group label="Palette"><PaletteEditor palette={spec.palette} onChange={(palette) => kit.edit({ palette })} /></Group>
          <Group label="Type">
            <SelectField testId="brand-font-display" label="Display" value={display.fontItemId ?? `family:${display.family}`} options={fontOptions(kit.fonts, display)} onChange={(v) => kit.edit({ typefaces: setFace(spec, "display", v, kit.fonts) })} />
            <SelectField testId="brand-font-text" label="Text" value={text.fontItemId ?? `family:${text.family}`} options={fontOptions(kit.fonts, text)} onChange={(v) => kit.edit({ typefaces: setFace(spec, "text", v, kit.fonts) })} />
            <NumberField testId="brand-base-size" label="Base size" value={spec.baseSize} min={12} max={24} step={1} suffix="px" onChange={(baseSize) => kit.edit({ baseSize })} />
            <SelectField testId="brand-scale" label="Scale" value={String(TYPE_RATIOS.reduce((b, r) => (Math.abs(r - spec.scaleRatio) < Math.abs(b - spec.scaleRatio) ? r : b), TYPE_RATIOS[0]))} options={TYPE_RATIOS.map((r) => ({ value: String(r), label: `${r}` }))} onChange={(v) => kit.edit({ scaleRatio: Number(v) })} />
            <NumberField testId="brand-radius" label="Corner radius" value={spec.radius} min={0} max={32} step={1} suffix="px" onChange={(radius) => kit.edit({ radius })} />
          </Group>
          <Group label="Voice"><TextField testId="brand-voice" label="Words, separated by commas" value={voice} maxLength={360} placeholder="calm, precise, warm" onChange={(v) => (setVoice(v), kit.edit({ voice: cleanVoice(v) }))} /></Group>
          <Group label="Export">
            <div className="flex flex-wrap gap-2">
              <Button testId="brand-download-design" variant="ghost" onClick={() => downloadText(`${fileBase(spec.name)}-DESIGN.md`, designMd(spec), "text/markdown")}><Download aria-hidden className="size-4" /> DESIGN.md</Button>
              <Button testId="brand-download-tokens" variant="ghost" onClick={() => downloadText(`${fileBase(spec.name)}-tokens.css`, tokensCss(spec), "text/css")}><Download aria-hidden className="size-4" /> tokens.css</Button>
              <Button testId="brand-save" onClick={() => void kit.save()} busy={kit.busy === "save"} disabled={!kit.make?.makeId || !!kit.busy}>Save to make</Button>
            </div>
            {kit.make?.makeId === null && <Notes testId="brand-make-note" notes={[`${kit.make.reason} The kit lives on this canvas; the downloads still work.`]} />}
            {kit.make === null && <Notes testId="brand-make-note" notes={["This copy does not record which items it came from. Rebuild from picks to save it; the downloads still work."]} />}
            {kit.saved && (
              <ul data-testid="brand-saved" className="mt-2 space-y-1 text-[13px] text-[#d4d4d4]">
                {kit.saved.map((o) => <li key={o.kind} className="flex items-center gap-1.5"><FileCheck2 aria-hidden className="size-3.5 text-[#a3a3a3]" /><ScopedAnchor href={o.url} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">{o.kind === "design-md" ? "DESIGN.md" : "tokens.css"}</ScopedAnchor><span className="text-[#737373]">{(o.bytes / 1024).toFixed(1)} KB</span></li>)}
              </ul>
            )}
          </Group>
        </>
      )}
    </PanelShell>
  );
}

export const Panel: MakerPanel = (props) => <BrandKitPanel key={props.frame.id} {...props} />;
