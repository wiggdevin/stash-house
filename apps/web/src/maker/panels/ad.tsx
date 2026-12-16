"use client";
/**
 * Side panel for an ad frame (owner: Maker-C). Composes the frame from a headline, subline and call to action, a
 * Background pick (full-bleed, split or inset media), Component picks (logos and marks), colours from a brand kit
 * on this canvas or a picked item, and a library font. Four layouts as pill tabs; switching one recomposes at once.
 * Every compose is one undo step; nodes the person locked stay. Escape collapses the panel. The contact sheet
 * (./ad-sheet, slice 2B) shows the headline in three layouts and applies one through the same compose step.
 */
import { AD_TEMPLATES, defaultTemplate } from "@stash/maker/ad";
import { type ItemSummary, type AdTemplateId } from "@stash/schema";
import { useEffect, useMemo, useState } from "react";
import { loadFonts, useItemTitles } from "../brand/data";
import { readAd } from "../brand/read";
import { Button, Group, Notes, PanelShell, PickChip, PillChoice, SelectField, TextField } from "../brand/ui";
import { kitsOnCanvas, useAd, type AdInputs } from "../brand/use-ad";
import { isLocalImage, type FontOption } from "@stash/maker/brand";
import { ItemDrop } from "@/maker-canvas/ItemDrop";
import { addPick, usePicks } from "../picks";
import type { MakerPanel, MakerPanelProps } from "../types";
import { AdSheet } from "./ad-sheet";
import { AdvancedFields, FootBar } from "@/maker-canvas/panel-slot";

const COMPONENTS_MAX = 6;

function AdPanel({ canvasId, doc, frame }: MakerPanelProps) {
  const picks = usePicks(canvasId);
  const titles = useItemTitles(picks.map((p) => p.itemId));
  const ad = useAd({ doc, canvasId, frame });
  const [collapsed, setCollapsed] = useState(false);
  const [fonts, setFonts] = useState<FontOption[]>([]);
  const onFrame = useMemo(() => readAd(doc, frame.id), [doc, frame.id]);
  const backgrounds = picks.filter((p) => p.role === "background");
  const components = picks.filter((p) => p.role === "component");
  const kits = useMemo(() => kitsOnCanvas(doc), [doc]);
  const [inputs, setInputs] = useState<AdInputs>(() => ({
    headline: onFrame.headline,
    subline: onFrame.subline,
    cta: onFrame.cta,
    templateId: onFrame.templateId,
    backgroundItemId: onFrame.backgroundItemId ?? backgrounds[0]?.itemId ?? null,
    componentItemIds: onFrame.built ? onFrame.componentItemIds : components.slice(0, COMPONENTS_MAX).map((p) => p.itemId),
    colors: kits.length ? `kit:${kits[kits.length - 1]!.frameId}` : "auto",
    fontItemId: "auto",
  }));
  const [dirty, setDirty] = useState(false);
  const built = onFrame.built || ad.composedTemplate !== null;

  useEffect(() => {
    let live = true;
    loadFonts()
      .then((f) => live && setFonts(f))
      .catch(() => live && setFonts([]));
    return () => {
      live = false;
    };
  }, []);

  const set = (patch: Partial<AdInputs>) => {
    setInputs((s) => ({ ...s, ...patch }));
    setDirty(true);
  };
  const compose = (next: AdInputs = inputs) => {
    setDirty(false);
    void ad.compose(next, fonts);
  };
  const hasBg = !!inputs.backgroundItemId;
  const shown: AdTemplateId = ad.composedTemplate ?? inputs.templateId ?? defaultTemplate(hasBg, frame);
  const background = (items: ItemSummary[]) => {
    const item = items[0]!;
    if (items.length !== 1 || !isLocalImage(item)) return "Drop one local image for the background.";
    addPick(canvasId, { itemId: item.id, part: null, role: "background" });
    set({ backgroundItemId: item.id });
  };
  const logos = (items: ItemSummary[]) => {
    const ids = [...new Set([...inputs.componentItemIds, ...items.map((item) => item.id)])];
    if (ids.length > COMPONENTS_MAX || !items.every(isLocalImage)) return "Use up to six local images for logos and components.";
    for (const item of items) addPick(canvasId, { itemId: item.id, part: null, role: "component" });
    set({ componentItemIds: ids });
  };
  const bgChoices = [...new Set([...backgrounds.map((p) => p.itemId), ...(inputs.backgroundItemId ? [inputs.backgroundItemId] : [])])];
  const compChoices = [...new Set([...components.map((p) => p.itemId), ...inputs.componentItemIds])];

  return (
    <PanelShell
      testId="maker-panel-ad"
      title="Ad"
      collapsed={collapsed}
      onCollapsedChange={setCollapsed}
    >
      <Group label="Layout">
        <PillChoice
          testId="ad-template"
          label="Ad layout"
          value={shown}
          options={AD_TEMPLATES.map((t) => ({ id: t.id, label: t.label, hint: t.needsMedia && !hasBg ? `${t.hint}. Needs a Background pick` : t.hint, disabled: t.needsMedia && !hasBg }))}
          onChange={(templateId) => {
            const next = { ...inputs, templateId };
            setInputs(next);
            if (built && inputs.headline.trim()) compose(next);
            else setDirty(true);
          }}
        />
      </Group>

      <Group label="Copy">
        <TextField testId="ad-headline" label="Headline" value={inputs.headline} maxLength={200} placeholder="Say the one thing" onChange={(headline) => set({ headline })} onEnter={() => compose()} />
      </Group>

      <Group label="Media">
        <div className="grid grid-cols-2 gap-2" data-testid={!bgChoices.length && !compChoices.length ? "ad-empty" : undefined}>
          <ItemDrop label="Background" onItems={background}>
            <div className="flex min-h-11 flex-wrap items-center justify-center gap-1 rounded-[10px] border border-dashed border-gray-700 p-1 text-xs text-muted-foreground">
              Drop background
              {bgChoices.map((id) => (
                <PickChip
                  key={id}
                  testId={`ad-bg-${id}`}
                  title={titles.get(id) ?? "Loading…"}
                  role="background"
                  pressed={inputs.backgroundItemId === id}
                  onClick={() => set({ backgroundItemId: inputs.backgroundItemId === id ? null : id })}
                />
              ))}
            </div>
          </ItemDrop>
          <ItemDrop label="Components" onItems={logos}>
            <div className="flex min-h-11 flex-wrap items-center justify-center gap-1 rounded-[10px] border border-dashed border-gray-700 p-1 text-xs text-muted-foreground">
              Drop logo
              {compChoices.map((id) => {
                const on = inputs.componentItemIds.includes(id);
                return (
                  <PickChip
                    key={id}
                    testId={`ad-component-${id}`}
                    title={titles.get(id) ?? "Loading…"}
                    role="component"
                    pressed={on}
                    onClick={() => set({ componentItemIds: on ? inputs.componentItemIds.filter((x) => x !== id) : [...inputs.componentItemIds, id].slice(0, COMPONENTS_MAX) })}
                  />
                );
              })}
            </div>
          </ItemDrop>
        </div>
      </Group>

      <AdvancedFields doc={doc} hidden={collapsed}>
        <Group label="Optional copy">
          <TextField testId="ad-subline" label="Subline" value={inputs.subline} maxLength={400} multiline placeholder="Optional" onChange={(subline) => set({ subline })} />
          <TextField testId="ad-cta" label="Call to action" value={inputs.cta} maxLength={60} placeholder="Optional, e.g. Shop now" onChange={(cta) => set({ cta })} onEnter={() => compose()} />
        </Group>
        <Group label="Style">
          <SelectField
            testId="ad-colors"
            label="Colours"
            value={inputs.colors}
            options={[
              { value: "auto", label: "Stash House dark" },
              ...kits.map((k) => ({ value: `kit:${k.frameId}`, label: `Kit: ${k.spec.name}` })),
              ...picks.map((p) => ({ value: `item:${p.itemId}`, label: `From ${titles.get(p.itemId) ?? "pick"}` })),
            ]}
            onChange={(colors) => set({ colors })}
          />
          <SelectField
            testId="ad-font"
            label="Font"
            value={inputs.fontItemId}
            options={[{ value: "auto", label: inputs.colors.startsWith("kit:") ? "Kit display face" : "Inter" }, ...fonts.map((f) => ({ value: f.itemId, label: f.family }))]}
            onChange={(fontItemId) => set({ fontItemId })}
          />
        </Group>

        <ItemDrop label="Contact sheet background" destination="Background" onItems={background}>
          <Group label="Contact sheet">
            <AdSheet canvasId={canvasId} doc={doc} frame={frame} inputs={inputs} fonts={fonts} ad={ad} onApplied={(templateId) => setInputs((s) => ({ ...s, templateId }))} />
          </Group>
        </ItemDrop>
      </AdvancedFields>

      <FootBar doc={doc} hidden={collapsed} inPlace="sticky -bottom-4 -mx-4 -mb-4" className="flex items-center gap-2 border-t border-white/[.06] bg-gray-950 p-3">
        <Button testId="ad-compose" onClick={() => compose()} busy={ad.busy} disabled={!inputs.headline.trim()}>
          {built ? "Update ad" : "Compose ad"}
        </Button>
        {dirty && built ? (
          <span role="status" data-testid="ad-dirty" className="text-[13px] text-[#a3a3a3]">
            Changes not on the frame yet
          </span>
        ) : null}
      </FootBar>
      <Notes testId="ad-notes" notes={ad.notes} />
      <Notes testId="ad-error" notes={ad.error ? [ad.error] : []} tone="error" />
      {ad.make && ad.make.makeId === null ? <Notes testId="ad-make-note" notes={[`${ad.make.reason} The ad lives on this canvas.`]} /> : null}
    </PanelShell>
  );
}

/** Keyed by frame so selecting another ad frame starts from that frame's nodes. */
export const Panel: MakerPanel = (props) => <AdPanel key={props.frame.id} {...props} />;
