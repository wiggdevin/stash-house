"use client";
import { designMd, isLocalImage, roleHex, roleName, tokensCss, typefaceFor, type FontOption } from "@stash/maker/brand";
import { contrast } from "@stash/maker/color";
import { BRAND_ROLES, type BrandKitSpec, type BrandRole, type BrandSwatch, type BrandTypeface, type ItemSummary, type PickRole } from "@stash/schema";
import { Download, FileCheck2, Plus, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
import { cn } from "@/lib/cn";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { FootBar } from "@/maker-canvas/panel-slot";
import { Badge, Button as UIButton, Field, IconButton, Row, Swatch, Tooltip } from "@/ui";
import { useItemTitles } from "../brand/data";
import { TYPE_RATIOS } from "../brand/read";
import { ActionMenu, Button, DROP_ZONE, EmptyState, FOOT, Group, Notes, NumberField, PanelShell, PickChip, SelectField, TextField } from "../brand/ui";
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
  const typed = draftHex === null || draftHex.startsWith("#") ? draftHex : `#${draftHex}`, against = bgLike ? "Contrast with the text colour" : "Contrast on the background";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap gap-1">
        <div role="listbox" aria-label="Palette swatches" data-testid="brand-palette" className="contents">
          {palette.map((w, j) => (
            <UIButton key={`${j}-${w.hex}`} variant="quiet" size="sm" role="option" aria-selected={j === i} aria-label={`${w.name}, ${roleName(w.role)}, ${w.hex}. Click to copy`} data-testid={`brand-swatch-${j}`} onClick={() => void pick(j)}
              className="size-8 p-0 ring-inset aria-selected:ring-2 aria-selected:ring-white max-sm:size-11 pointer-coarse:size-11"><Swatch color={w.hex} /></UIButton>
          ))}
        </div>
        {palette.length < 12 && <IconButton icon={Plus} label="Add a swatch" data-testid="brand-swatch-add" onClick={() => { onChange([...palette, { name: "Accent", hex: s?.hex ?? "#888888", role: "accent" }]); setSelected(palette.length); }} />}
      </div>
      <div className="flex min-w-0 items-center gap-2">
        {s && <Tooltip label={against}><Badge data-testid="brand-swatch-aa" data-grade={grade} aria-description={against} className={cn("tabular-nums", grade === "Fill only" && "text-destructive")}>{ratio.toFixed(1)}:1 {grade}</Badge></Tooltip>}
        <p role="status" aria-live="polite" data-testid="brand-swatch-copied" className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{copied ? `Copied ${copied}` : ""}</p>
        {s && <IconButton icon={Trash2} label={`Remove ${s.name}`} data-testid="brand-swatch-remove" disabled={palette.length <= 2} onClick={() => { onChange(palette.filter((_, j) => j !== i)); setSelected(Math.max(0, i - 1)); }} />}
      </div>
      {s && (
        <div data-testid="brand-swatch-editor" className="grid grid-cols-5 gap-2 *:col-span-3 *:odd:col-span-2">
          <Field type="color" label="Colour" aria-label={`Colour of ${s.name}`} data-testid="brand-swatch-color" value={s.hex} onChange={(e) => set({ hex: e.target.value.toLowerCase() })} className="w-full cursor-pointer p-1" />
          <Field label="Name" aria-label="Swatch name" data-testid="brand-swatch-name" value={draftName ?? s.name} maxLength={40} onBlur={() => setDraftName(null)}
            onChange={(e) => { const v = cleanText(e.target.value); setDraftName(v); if (v.trim()) set({ name: v }); }} />
          <Field label="Hex" aria-label={`Hex of ${s.name}`} data-testid="brand-swatch-hex" value={draftHex ?? s.hex} maxLength={7} spellCheck={false} aria-invalid={typed !== null && !HEX.test(typed)} onBlur={() => setDraftHex(null)}
            onChange={(e) => { const v = e.target.value.trim(); setDraftHex(v); const hex = v.startsWith("#") ? v : `#${v}`; if (HEX.test(hex)) set({ hex: hex.toLowerCase() }); }} className="px-2 font-mono" />
          <SelectField testId="brand-swatch-role" label="Role" value={s.role} options={BRAND_ROLES.map((r) => ({ value: r, label: roleName(r as BrandRole) }))} onChange={(v) => set({ role: v as BrandRole })} />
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
  // The first build swaps the foot's Build for Save. Keep focus on building, now Rebuild, so a repeated Enter never saves.
  const buildButton = useRef<HTMLButtonElement>(null), refocus = useRef(false), built = !!spec;
  const build = () => { refocus.current = document.activeElement === buildButton.current; void kit.build(name.trim() || "Brand kit", active); };
  useEffect(() => { if (built && refocus.current) buildButton.current?.focus({ preventScroll: true }); refocus.current = false; }, [built]);
  const receive = (role: PickRole) => (items: ItemSummary[]) => {
    if (role === "component" && !items.every(isLocalImage)) return "Drop local images for logos.";
    items.forEach((item) => addPick(canvasId, { itemId: item.id, part: null, role }));
    setOff((prev) => { const next = new Set(prev); items.forEach((i) => next.delete(i.id)); return next; });
  };
  return (
    <PanelShell testId="maker-panel-brand-kit" title="Brand kit" subtitle={spec?.name} collapsed={collapsed} onCollapsedChange={setCollapsed}>
      <ItemDrop label="Brand sources" onItems={receive("background")}>
        <Group label="Sources" aside={picks.length > 0 && <span className="text-xs text-muted-foreground">{active.length} of {picks.length}</span>}>
          {picks.length ? (
            <div className="flex flex-wrap gap-1.5" data-testid="brand-picks">
              {picks.map((p) => <PickChip key={`${p.itemId}:${p.part ?? ""}`} testId={`brand-pick-${p.itemId}`} title={titles.get(p.itemId) ?? "Loading…"} role={p.role} pressed={!off.has(p.itemId)} onClick={() => setOff((s) => { const n = new Set(s); n.has(p.itemId) ? n.delete(p.itemId) : n.add(p.itemId); return n; })} />)}
            </div>
          ) : <EmptyState testId="brand-empty">Drop references here, or {spec ? "rebuild" : "build"} a neutral kit.</EmptyState>}
          <ItemDrop label="Brand logos" onItems={receive("component")}><div className={cn("mt-2", DROP_ZONE)}>Drop logos here</div></ItemDrop>
          <div className="mt-3"><TextField testId="brand-name" label="Kit name" value={name} maxLength={120} onChange={setName} onEnter={build} /></div>
          {spec && <div className="mt-3 flex"><Button ref={buildButton} testId="brand-build" variant="ghost" onClick={build} busy={kit.busy === "build"} disabled={!!kit.busy}>Rebuild from picks</Button></div>}
          <Notes testId="brand-notes" notes={kit.notes} />
        </Group>
      </ItemDrop>
      {spec && display && text && (
        <>
          <Group label="Palette"><PaletteEditor palette={spec.palette} onChange={(palette) => kit.edit({ palette })} /></Group>
          <Group label="Type">
            <div className="grid gap-stack">
              <SelectField testId="brand-font-display" label="Display" value={display.fontItemId ?? `family:${display.family}`} options={fontOptions(kit.fonts, display)} onChange={(v) => kit.edit({ typefaces: setFace(spec, "display", v, kit.fonts) })} />
              <SelectField testId="brand-font-text" label="Text" value={text.fontItemId ?? `family:${text.family}`} options={fontOptions(kit.fonts, text)} onChange={(v) => kit.edit({ typefaces: setFace(spec, "text", v, kit.fonts) })} />
              <NumberField testId="brand-base-size" label="Base size" value={spec.baseSize} min={12} max={24} step={1} suffix="px" onChange={(baseSize) => kit.edit({ baseSize })} />
              <SelectField testId="brand-scale" label="Scale" value={String(TYPE_RATIOS.reduce((b, r) => (Math.abs(r - spec.scaleRatio) < Math.abs(b - spec.scaleRatio) ? r : b), TYPE_RATIOS[0]))} options={TYPE_RATIOS.map((r) => ({ value: String(r), label: `${r}` }))} onChange={(v) => kit.edit({ scaleRatio: Number(v) })} />
              <NumberField testId="brand-radius" label="Corner radius" value={spec.radius} min={0} max={32} step={1} suffix="px" onChange={(radius) => kit.edit({ radius })} />
            </div>
          </Group>
          <Group label="Voice" bare><TextField testId="brand-voice" label="Voice words, separated by commas" value={voice} maxLength={360} placeholder="calm, precise, warm" onChange={(v) => (setVoice(v), kit.edit({ voice: cleanVoice(v) }))} /></Group>
        </>
      )}
      <FootBar doc={doc} hidden={collapsed} {...FOOT}>
        {kit.error && <div className="-mt-2 w-full"><Notes testId="brand-error" notes={[kit.error]} tone="error" /></div>}
        {spec && kit.make?.makeId === null && <div className="-mt-2 w-full"><Notes testId="brand-make-note" notes={[`${kit.make.reason} The kit lives on this canvas.`]} /></div>}
        {spec && kit.make === null && <div className="-mt-2 w-full"><Notes testId="brand-make-note" notes={["This copy does not record which items it came from. Rebuild from picks to save it."]} /></div>}
        {spec && kit.saved && (
          <ul data-testid="brand-saved" className="flex w-full flex-wrap gap-x-3 gap-y-1 text-xs">
            {kit.saved.map((o) => <li key={o.kind} className="flex items-center gap-1"><FileCheck2 aria-hidden className="size-4 text-muted-foreground" /><ScopedAnchor href={o.url} target="_blank" rel="noreferrer" className="inline-flex items-center underline-offset-2 hover:underline max-sm:min-h-11 pointer-coarse:min-h-11">{o.kind === "design-md" ? "DESIGN.md" : "tokens.css"}</ScopedAnchor><span className="text-muted-foreground">{(o.bytes / 1024).toFixed(1)} KB</span></li>)}
          </ul>
        )}
        {spec ? <Button key="save" testId="brand-save" onClick={() => void kit.save()} busy={kit.busy === "save"} disabled={!kit.make?.makeId || !!kit.busy}>Save to make</Button>
          : <Button key="build" ref={buildButton} testId="brand-build" onClick={build} busy={kit.busy === "build"} disabled={!!kit.busy}>Build kit</Button>}
        {spec && (
          <ActionMenu testId="brand-more" label="More kit actions">
            <Row data-testid="brand-download-design" onClick={() => downloadText(`${fileBase(spec.name)}-DESIGN.md`, designMd(spec), "text/markdown")}><Download aria-hidden className="size-4" /> DESIGN.md</Row>
            <Row data-testid="brand-download-tokens" onClick={() => downloadText(`${fileBase(spec.name)}-tokens.css`, tokensCss(spec), "text/css")}><Download aria-hidden className="size-4" /> tokens.css</Row>
          </ActionMenu>
        )}
      </FootBar>
    </PanelShell>
  );
}

export const Panel: MakerPanel = (props) => <BrandKitPanel key={props.frame.id} {...props} />;
