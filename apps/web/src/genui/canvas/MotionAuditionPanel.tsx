"use client";
/**
 * Host of a pinned MotionAudition (integrator W3 j; make-types spec section 4): `targetIds` = the motion frame its source
 * names, `state` = `{ chosenPreset }`. It gives the motion parts that frame and its layers, and runs a pick through the
 * `motion.*` intent rows. Applying a preset writes the steps and the panel's chosen preset in one LOCAL transaction, so
 * one Cmd+Z undoes both.
 */
import { frameChildren, getFrame, getLivePanel, LOCAL, setLivePanelState } from "@stash/doc";
import { MotionPresetSchema, type FrameNode, type MotionPreset, type NativeNode } from "@stash/schema";
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { MOTION_INTENTS, type MotionIntentName } from "@/genui/intents";
import { MotionContext, type MotionHost } from "@/genui/lib/motion/host";
import MotionRenderer from "@/genui/lib/motion/library";
import { readMotionAudition } from "@/genui/lib/motion/source";
import { presetTargets } from "@/maker/motion/intents";
import type { MakerActResult } from "@/maker/types";

/** The bound frame, its layers and the chosen preset, re-read on every doc change (same object while nothing changed). */
function useBound(doc: Y.Doc, panelId: string) {
  const sub = useCallback(
    (l: () => void) => {
      doc.on("update", l);
      return () => doc.off("update", l);
    },
    [doc],
  );
  const get = useMemo(() => {
    let last: { key: string; v: { frame: FrameNode | null; kids: NativeNode[]; chosen: MotionPreset | null } } | null = null;
    return () => {
      const panel = getLivePanel(doc, panelId);
      const f = panel?.targetIds[0] ? getFrame(doc, panel.targetIds[0]) : null;
      const frame = f?.makeType === "motion" ? f : null;
      const kids = frame ? frameChildren(doc, frame.id) : [];
      const c = MotionPresetSchema.safeParse(panel?.state.chosenPreset);
      const v = { frame, kids, chosen: c.success ? c.data : null };
      const key = JSON.stringify(v);
      if (last?.key !== key) last = { key, v };
      return last.v;
    };
  }, [doc, panelId]);
  return useSyncExternalStore(sub, get, get);
}

export function MotionAuditionPanel({ doc, panelId, program, locked }: { doc: Y.Doc; panelId: string; program: string; locked: boolean }) {
  const { frame, kids, chosen } = useBound(doc, panelId);
  const [note, setNote] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const host = useMemo<MotionHost | null>(() => {
    if (!frame) return null;
    const act = (name: MotionIntentName, payload: Record<string, unknown>) => {
      if (locked) return setNote({ text: "Panel is locked", tone: "error" });
      if (name !== "motion.applyPreset") return setNote({ text: "Open the motion frame to change that.", tone: "error" });
      const out: { r: MakerActResult } = { r: { ok: false, reason: "That did not work." } };
      doc.transact(() => {
        out.r = MOTION_INTENTS["motion.applyPreset"](payload, { doc, frameId: frame.id });
        if (out.r.ok) setLivePanelState(doc, panelId, { chosenPreset: payload.preset as MotionPreset }, LOCAL);
      }, LOCAL);
      const { r } = out;
      setNote(r.ok ? { text: r.status, tone: "ok" } : { text: r.reason, tone: "error" });
    };
    return { frame, kids, targets: presetTargets(frame, kids, []), chosen, act };
  }, [doc, panelId, frame, kids, chosen, locked]);
  return (
    <MotionContext.Provider value={host}>
      <MotionRenderer program={program} />
      <p data-testid="motion-audition-status" role="status" className={note?.tone === "error" ? "mt-2 text-xs text-destructive" : "mt-2 text-xs text-muted-foreground"}>
        {note?.text ?? (frame ? `Applies to ${frame.name}` : "Its motion frame was deleted")}
      </p>
    </MotionContext.Provider>
  );
}

/** The frame a chat MotionAudition names and its layers, re-read on every doc change (same object while unchanged). */
function useNamed(doc: Y.Doc, frameId: string | null) {
  const sub = useCallback(
    (l: () => void) => {
      doc.on("update", l);
      return () => doc.off("update", l);
    },
    [doc],
  );
  const get = useMemo(() => {
    let last: { key: string; v: { frame: FrameNode | null; kids: NativeNode[] } } | null = null;
    return () => {
      const f = frameId ? getFrame(doc, frameId) : null;
      const frame = f?.makeType === "motion" ? f : null;
      const v = { frame, kids: frame ? frameChildren(doc, frame.id) : [] };
      const key = JSON.stringify(v);
      if (last?.key !== key) last = { key, v };
      return last.v;
    };
  }, [doc, frameId]);
  return useSyncExternalStore(sub, get, get);
}

/**
 * A MotionAudition in a chat turn with a canvas open (3z BLOCK 4): the presets play as real previews of the frame the
 * source names, read only (Pin applies). A frame that is not on this canvas leaves the library's "Open this motion
 * frame" line.
 */
export function MotionChatPanel({ doc, source, program }: { doc: Y.Doc; source: string; program: string }) {
  const frameId = readMotionAudition(source)?.frameId ?? null;
  const { frame, kids } = useNamed(doc, frameId);
  const host = useMemo<MotionHost | null>(() => (frame ? { frame, kids, targets: presetTargets(frame, kids, []), chosen: null, readOnly: true, act: () => {} } : null), [frame, kids]);
  return (
    <MotionContext.Provider value={host}>
      <MotionRenderer program={program} />
    </MotionContext.Provider>
  );
}
