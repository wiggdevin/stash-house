"use client";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { ScopedAnchor } from "@/lib/auth/scoped-tags";
/**
 * Side panel for a brand-kit frame (owner: Maker-C). Builds a kit from the tray picks (Background picks give colour
 * and type, Component picks go on the page), lays it out as native nodes, and edits it in place: palette roles with
 * contrast grades, display and text faces, the type ramp, corner radius and voice. Exports DESIGN.md and tokens.css
 * as downloads, and saves them to the make when the frame has one. Escape collapses the panel.
 */
import { designMd, isLocalImage, tokensCss, typefaceFor, type FontOption } from "@stash/maker/brand";
import type { BrandKitSpec, BrandTypeface, ItemSummary, PickRole } from "@stash/schema";
import { Download, FileCheck2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useItemTitles } from "../brand/data";
import { downloadText } from "../brand/download";
import { PaletteEditor } from "../brand/palette-editor";
import { TYPE_RATIOS } from "../brand/read";
import { Button, EmptyState, Group, Notes, NumberField, PanelShell, PickChip, SelectField, TextField } from "../brand/ui";
import { useBrandKit } from "../brand/use-brand-kit";
import { addPick, usePicks } from "../picks";
import type { MakerPanel, MakerPanelProps } from "../types";

const VOICE_MAX = 8;
const cleanVoice = (v: string) =>
  v
    .split(",")
    .map((w) => w.replace(/[<>{}`;\\\n\r]/g, "").trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, VOICE_MAX);
const fileBase = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "brand-kit";

function fontOptions(fonts: readonly FontOption[], current: BrandTypeface) {
  const list = fonts.map((f) => ({ value: f.itemId, label: f.family }));
  if (!current.fontItemId || !fonts.some((f) => f.itemId === current.fontItemId)) list.unshift({ value: `family:${current.family}`, label: current.family });
  return list;
}

function setFace(spec: BrandKitSpec, role: "display" | "text", value: string, fonts: readonly FontOption[]): BrandTypeface[] {
  const f = fonts.find((x) => x.itemId === value);
  const now = typefaceFor(spec.typefaces, role);
  const next: BrandTypeface = f ? { ...now, role, family: f.family, fontItemId: f.itemId } : now;
  const rest = spec.typefaces.filter((t) => t.role !== role);
  return role === "display" ? [next, ...rest] : [...rest.filter((t) => t.role === "display"), next, ...rest.filter((t) => t.role === "mono")];
}

function BrandKitPanel({ canvasId, doc, frame }: MakerPanelProps) {
  const picks = usePicks(canvasId);
  const titles = useItemTitles(picks.map((p) => p.itemId));
  const kit = useBrandKit({ doc, canvasId, frame });
  const { spec } = kit;
  const [collapsed, setCollapsed] = useState(false);
  const [name, setName] = useState(spec?.name ?? (frame.name.trim() || "Brand kit"));
  const specVoice = (spec?.voice ?? []).join(", ");
  const [voice, setVoice] = useState(specVoice);
  // A build or rebuild replaces the kit's voice: show it, unless the field already says the same words (audit 2026-12-15).
  useEffect(() => setVoice((v) => (cleanVoice(v).join(", ") === specVoice ? v : specVoice)), [specVoice]);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const active = useMemo(() => picks.filter((p) => !off.has(p.itemId)), [picks, off]);
  const display = spec ? typefaceFor(spec.typefaces, "display") : null;
  const text = spec ? typefaceFor(spec.typefaces, "text") : null;
  const build = () => void kit.build(name.trim() || "Brand kit", active);

  const receive = (role: PickRole) => (items: ItemSummary[]) => {
    if (role === "component" && !items.every(isLocalImage)) return "Drop local images for logos.";
    for (const item of items) addPick(canvasId, { itemId: item.id, part: null, role });
    setOff((prev) => {
      const next = new Set(prev);
      for (const item of items) next.delete(item.id);
      return next;
    });
  };

  return (
    <PanelShell testId="maker-panel-brand-kit" title="Brand kit" subtitle={spec ? spec.name : "Palette, type and components from your picks"} collapsed={collapsed} onCollapsedChange={setCollapsed}>
      <ItemDrop label="Brand sources" onItems={receive("background")}>
        <Group label="Sources" aside={<span className="text-xs text-muted-foreground">{active.length} of {picks.length}</span>}>
          {picks.length ? (
            <div className="flex flex-wrap gap-1.5" data-testid="brand-picks">
              {picks.map((p) => (
                <PickChip
                  key={`${p.itemId}:${p.part ?? ""}`}
                  testId={`brand-pick-${p.itemId}`}
                  title={titles.get(p.itemId) ?? "Loading…"}
                  role={p.role}
                  pressed={!off.has(p.itemId)}
                  onClick={() =>
                    setOff((s) => {
                      const n = new Set(s);
                      if (n.has(p.itemId)) n.delete(p.itemId);
                      else n.add(p.itemId);
                      return n;
                    })
                  }
                />
              ))}
            </div>
          ) : (
            <EmptyState testId="brand-empty" title={spec ? "No picks in the tray" : "Pick what the brand looks like"}>
              Drop references here for colour and type, or build a neutral kit.
            </EmptyState>
          )}
          <ItemDrop label="Brand logos" onItems={receive("component")}>
            <div className="mt-2 rounded-[10px] border border-dashed border-gray-700 p-2 text-center text-xs text-muted-foreground">Drop logos here</div>
          </ItemDrop>
          <div className="mt-3">
            <TextField testId="brand-name" label="Kit name" value={name} maxLength={120} onChange={setName} onEnter={build} />
          </div>
          <div className="mt-1 flex gap-2">
            <Button testId="brand-build" onClick={build} busy={kit.busy === "build"} disabled={!!kit.busy}>
              {spec ? "Rebuild from picks" : "Build kit"}
            </Button>
          </div>
          <Notes testId="brand-notes" notes={kit.notes} />
          <Notes testId="brand-error" notes={kit.error ? [kit.error] : []} tone="error" />
        </Group>
      </ItemDrop>
      {spec && display && text ? (
        <>
          <Group label="Palette">
            <PaletteEditor palette={spec.palette} onChange={(palette) => kit.edit({ palette })} />
          </Group>
          <Group label="Type">
            <SelectField testId="brand-font-display" label="Display" value={display.fontItemId ?? `family:${display.family}`} options={fontOptions(kit.fonts, display)} onChange={(v) => kit.edit({ typefaces: setFace(spec, "display", v, kit.fonts) })} />
            <SelectField testId="brand-font-text" label="Text" value={text.fontItemId ?? `family:${text.family}`} options={fontOptions(kit.fonts, text)} onChange={(v) => kit.edit({ typefaces: setFace(spec, "text", v, kit.fonts) })} />
            <NumberField testId="brand-base-size" label="Base size" value={spec.baseSize} min={12} max={24} step={1} suffix="px" onChange={(baseSize) => kit.edit({ baseSize })} />
            <SelectField
              testId="brand-scale"
              label="Scale"
              value={String(TYPE_RATIOS.reduce((b, r) => (Math.abs(r - spec.scaleRatio) < Math.abs(b - spec.scaleRatio) ? r : b), TYPE_RATIOS[0]))}
              options={TYPE_RATIOS.map((r) => ({ value: String(r), label: `${r}` }))}
              onChange={(v) => kit.edit({ scaleRatio: Number(v) })}
            />
            <NumberField testId="brand-radius" label="Corner radius" value={spec.radius} min={0} max={32} step={1} suffix="px" onChange={(radius) => kit.edit({ radius })} />
          </Group>
          <Group label="Voice">
            <TextField
              testId="brand-voice"
              label="Words, separated by commas"
              value={voice}
              maxLength={360}
              placeholder="calm, precise, warm"
              onChange={(v) => {
                setVoice(v);
                kit.edit({ voice: cleanVoice(v) });
              }}
            />
          </Group>
          <Group label="Export">
            <div className="flex flex-wrap gap-2">
              <Button testId="brand-download-design" variant="ghost" onClick={() => downloadText(`${fileBase(spec.name)}-DESIGN.md`, designMd(spec), "text/markdown")}>
                <Download aria-hidden className="size-4" /> DESIGN.md
              </Button>
              <Button testId="brand-download-tokens" variant="ghost" onClick={() => downloadText(`${fileBase(spec.name)}-tokens.css`, tokensCss(spec), "text/css")}>
                <Download aria-hidden className="size-4" /> tokens.css
              </Button>
              <Button testId="brand-save" onClick={() => void kit.save()} busy={kit.busy === "save"} disabled={!kit.make?.makeId || !!kit.busy}>
                Save to make
              </Button>
            </div>
            {kit.make && kit.make.makeId === null ? <Notes testId="brand-make-note" notes={[`${kit.make.reason} The kit lives on this canvas; the downloads still work.`]} /> : null}
            {kit.make === null ? <Notes testId="brand-make-note" notes={["This copy does not record which items it came from. Rebuild from picks to save it; the downloads still work."]} /> : null}
            {kit.saved ? (
              <ul data-testid="brand-saved" className="mt-2 space-y-1 text-[13px] text-[#d4d4d4]">
                {kit.saved.map((o) => (
                  <li key={o.kind} className="flex items-center gap-1.5">
                    <FileCheck2 aria-hidden className="size-3.5 text-[#a3a3a3]" />
                    <ScopedAnchor href={o.url} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">
                      {o.kind === "design-md" ? "DESIGN.md" : "tokens.css"}
                    </ScopedAnchor>
                    <span className="text-[#737373]">{(o.bytes / 1024).toFixed(1)} KB</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </Group>
        </>
      ) : null}
    </PanelShell>
  );
}

/** Keyed by frame so selecting another kit frame starts from that frame's nodes. */
export const Panel: MakerPanel = (props) => <BrandKitPanel key={props.frame.id} {...props} />;
