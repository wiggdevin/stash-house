"use client";
/**
 * The host of a pinned campaign brief (slice 2C). It reads the panel, its fixed targets and the canvas picks from the
 * doc on every change, hands the CampaignBrief panel what to draw (genui/lib/campaign/host), and runs each person
 * action through the campaign.* intent rows (origin local-user). LivePanelNode mounts it for `libraryId === "campaign"`
 * (integrator request: docs/qa/design-companion/2c/integrator-mount.patch).
 */
import { getFrame, getLivePanel } from "@stash/doc";
import type { FontOption } from "@stash/maker/brand";
import type { LivePanelNode } from "@stash/schema";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { CAMPAIGN_INTENTS, type CampaignIntentName } from "@/genui/intents";
import { CampaignContext, type CampaignChoice, type CampaignHost, type CampaignStatus } from "@/genui/lib/campaign/host";
import CampaignRenderer from "@/genui/lib/campaign/library";
import { campaignProgram, readCampaignBrief, readCampaignState } from "@/genui/lib/campaign/source";
import { loadFonts, useItemTitles } from "../brand/data";
import { kitsOnCanvas } from "../brand/use-ad";
import { usePicks } from "../picks";
import { handEdits } from "./hand-edits";
import { campaignTargets, chipLabel, liveTargets, updateLabel } from "./targets";
import type { PlanFn } from "./update";

/** A counter that moves on every doc update, so the panel re-reads the doc. The ref holds the latest count now. */
function useDocVersion(doc: Y.Doc): [number, { readonly current: number }] {
  const ref = useRef(0);
  const subscribe = useCallback(
    (fn: () => void) => {
      const on = () => {
        ref.current += 1;
        fn();
      };
      doc.on("update", on);
      return () => doc.off("update", on);
    },
    [doc],
  );
  return [useSyncExternalStore(subscribe, () => ref.current, () => 0), ref];
}

/** A status line belongs to the doc as it was when it was said: any later change (undo, a deleted ad, an edit) makes it stale. */
export function currentStatus(status: (CampaignStatus & { at: number }) | null, version: number): CampaignStatus | null {
  if (!status || status.at !== version) return null;
  const { at: _at, ...rest } = status;
  return rest;
}

let fontsOnce: Promise<FontOption[]> | null = null;
const fontList = () => (fontsOnce ??= loadFonts().catch((e) => ((fontsOnce = null), Promise.reject(e))));

export type CampaignLivePanelProps = {
  doc: Y.Doc;
  canvasId: string;
  panel: Pick<LivePanelNode, "id">;
  focusNodes?: (ids: readonly string[]) => void;
  /** Test seams. */
  fonts?: readonly FontOption[];
  plan?: PlanFn;
};

export function CampaignLivePanel({ doc, canvasId, panel: { id }, focusNodes, fonts: fixedFonts, plan }: CampaignLivePanelProps) {
  const [version, docVersion] = useDocVersion(doc);
  const picks = usePicks(canvasId);
  const [fonts, setFonts] = useState<readonly FontOption[]>(fixedFonts ?? []);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<(CampaignStatus & { at: number }) | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (fixedFonts) return;
    let live = true;
    fontList().then(
      (f) => live && setFonts(f),
      () => undefined, // No font list: the picker offers Auto and the brief's own font only.
    );
    return () => {
      live = false;
    };
  }, [fixedFonts]);

  const view = useMemo(() => {
    void version;
    const node = getLivePanel(doc, id);
    const brief = node ? readCampaignBrief(node.source) : null;
    if (!node || !brief) return null;
    const state = readCampaignState(node.state, brief);
    const targets = campaignTargets(doc, node);
    return { node, brief, state, targets, program: campaignProgram(node.source), kits: kitsOnCanvas(doc) };
  }, [doc, id, version]);

  const ids = useMemo(() => {
    const s = view?.state;
    return [...picks.map((p) => p.itemId), ...(s?.backgroundItemId ? [s.backgroundItemId] : []), ...(s?.componentItemIds ?? []), ...(s?.colors.startsWith("item:") ? [s.colors.slice(5)] : [])];
  }, [picks, view?.state]);
  const titles = useItemTitles(ids);

  const act = useCallback(
    (name: CampaignIntentName, payload: Record<string, unknown>) => {
      const keyboardUndo = !window.matchMedia?.("(pointer: coarse)").matches;
      const ctx = { doc, canvasId, panelId: id, picks, fonts, focusNodes, plan, keyboardUndo };
      const say = (r: { ok: true; status: string } | { ok: false; reason: string }) => {
        if (r.ok && !r.status) return;
        setStatus({ tone: r.ok ? "ok" : "error", text: r.ok ? r.status : r.reason, seq: ++seq.current, at: docVersion.current });
      };
      if (name === "campaign.update") {
        setBusy(true);
        void CAMPAIGN_INTENTS["campaign.update"](payload, ctx)
          .then(say, (e: unknown) => say({ ok: false, reason: e instanceof Error ? e.message : "The update failed. Nothing changed." }))
          .finally(() => setBusy(false));
        return;
      }
      const r = CAMPAIGN_INTENTS[name](payload, ctx);
      // Quiet saves: only a refusal is shown; the field already shows the new value.
      if (!r.ok) say(r);
    },
    [doc, canvasId, id, picks, fonts, focusNodes, plan, docVersion],
  );

  const host = useMemo<CampaignHost | null>(() => {
    if (!view) return null;
    const { node, state, targets, kits } = view;
    const title = (itemId: string) => titles.get(itemId) ?? "Library item";
    const live = liveTargets(targets);
    const withCurrent = (list: CampaignChoice[], value: string | null, label: (v: string) => string) => (value && !list.some((c) => c.value === value) ? [...list, { value, label: label(value) }] : list);
    const backgrounds = withCurrent(
      picks.filter((p) => p.role === "background" || !p.role).map((p) => ({ value: p.itemId, label: title(p.itemId) })),
      state.backgroundItemId,
      title,
    );
    const components = [...new Set([...picks.filter((p) => p.role === "component").map((p) => p.itemId), ...state.componentItemIds])].map((v) => ({ value: v, label: title(v) }));
    const colours = withCurrent(
      [
        { value: "auto", label: "Auto" },
        ...kits.map((k) => ({ value: `kit:${k.frameId}`, label: `Kit · ${getFrame(doc, k.frameId)?.name || "Brand kit"}` })),
        ...picks.map((p) => ({ value: `item:${p.itemId}`, label: `Colours of ${title(p.itemId)}` })),
      ],
      state.colors,
      (v) => (v.startsWith("item:") ? `Colours of ${title(v.slice(5))}` : "Brand kit (deleted)"),
    );
    const fontChoices = withCurrent([{ value: "auto", label: "Auto" }, ...fonts.map((f) => ({ value: f.itemId, label: f.family }))], state.fontItemId, () => "Chosen font");
    const blocked = node.locked ? "The panel is locked. Unlock it to edit the campaign." : live.length === 0 ? (targets.every((t) => !t.frame) ? "Every ad in this campaign was deleted." : "Every ad in this campaign is locked.") : null;
    return {
      state,
      rows: targets.map((t) => ({ index: t.index, label: t.label, gone: !t.frame, locked: !!t.frame?.locked, template: state.templates[t.index] ?? "auto" })),
      chip: chipLabel(targets),
      updateLabel: updateLabel(targets),
      blocked: node.locked ? blocked : null,
      canUpdate: live.length > 0 && !!state.headline.trim(),
      warnings: handEdits(doc, state, targets).map((w) => w.message),
      backgrounds,
      components,
      colours,
      fonts: fontChoices,
      busy,
      status: blocked && !node.locked ? { tone: "ok", text: blocked, seq: -1 } : currentStatus(status, version),
      act,
    };
  }, [view, picks, titles, fonts, busy, status, act, doc, version]);

  if (!view || !host) return <p className="text-xs text-muted-foreground">This campaign panel needs a newer version of the app.</p>;
  if (!view.program) return <p className="text-xs text-muted-foreground">This campaign panel could not be read.</p>;
  return (
    <CampaignContext.Provider value={host}>
      <CampaignRenderer program={view.program} />
    </CampaignContext.Provider>
  );
}
