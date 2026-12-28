"use client";
import { frameChildren, getFrame, getLivePanel, LOCAL, setLivePanelState } from "@stash/doc";
import { MotionPresetSchema, type FrameNode, type MotionPreset, type NativeNode } from "@stash/schema";
import { useCallback, useMemo, useState } from "react";
import type * as Y from "yjs";
import { MOTION_INTENTS, type MotionIntentName } from "@/genui/intents";
import { MotionContext, type MotionHost } from "@/genui/lib/motion/host";
import MotionRenderer from "@/genui/lib/motion/library";
import { readMotionAudition } from "@/genui/lib/motion/source";
import { presetTargets } from "@/maker/motion/intents";
import type { MakerActResult } from "@/maker/types";
import { useDocSnapshot } from "./useLivePanels";

const EMPTY: { frame: FrameNode | null; kids: NativeNode[]; chosen: MotionPreset | null } = { frame: null, kids: [], chosen: null };
const readMotionFrame = (doc: Y.Doc, frameId: string | null | undefined, chosen: MotionPreset | null = null) => {
  const f = frameId ? getFrame(doc, frameId) : null, frame = f?.makeType === "motion" ? f : null;
  return { frame, kids: frame ? frameChildren(doc, frame.id) : [], chosen };
};

export function MotionAuditionPanel({ doc, panelId, program, locked }: { doc: Y.Doc; panelId: string; program: string; locked: boolean }) {
  const read = useCallback(() => {
    const panel = getLivePanel(doc, panelId), c = MotionPresetSchema.safeParse(panel?.state.chosenPreset);
    return readMotionFrame(doc, panel?.targetIds[0], c.success ? c.data : null);
  }, [doc, panelId]);
  const { frame, kids, chosen } = useDocSnapshot(doc, read, EMPTY), [note, setNote] = useState<{ text: string; tone: "ok" | "error" } | null>(null);
  const host = useMemo<MotionHost | null>(() => !frame ? null : {
    frame, kids, targets: presetTargets(frame, kids, []), chosen,
    act(name: MotionIntentName, payload: Record<string, unknown>) {
      if (locked) return setNote({ text: "Panel is locked", tone: "error" });
      if (name !== "motion.applyPreset") return setNote({ text: "Open the motion frame to change that.", tone: "error" });
      const out: { r: MakerActResult } = { r: { ok: false, reason: "That did not work." } };
      doc.transact(() => {
        out.r = MOTION_INTENTS["motion.applyPreset"](payload, { doc, frameId: frame.id });
        if (out.r.ok) setLivePanelState(doc, panelId, { chosenPreset: payload.preset as MotionPreset }, LOCAL);
      }, LOCAL);
      setNote(out.r.ok ? { text: out.r.status, tone: "ok" } : { text: out.r.reason, tone: "error" });
    },
  }, [doc, panelId, frame, kids, chosen, locked]);
  return (
    <MotionContext.Provider value={host}>
      <MotionRenderer program={program} />
      <p data-testid="motion-audition-status" role="status" className={note?.tone === "error" ? "mt-stack text-xs text-destructive" : "mt-stack text-xs text-muted-foreground"}>{note?.text ?? (frame ? `Applies to ${frame.name}` : "Its motion frame was deleted")}</p>
    </MotionContext.Provider>
  );
}

export function MotionChatPanel({ doc, source, program }: { doc: Y.Doc; source: string; program: string }) {
  const frameId = readMotionAudition(source)?.frameId ?? null;
  const read = useCallback(() => readMotionFrame(doc, frameId), [doc, frameId]);
  const { frame, kids } = useDocSnapshot(doc, read, EMPTY);
  const host = useMemo<MotionHost | null>(() => (frame ? { frame, kids, targets: presetTargets(frame, kids, []), chosen: null, readOnly: true, act: () => {} } : null), [frame, kids]);
  return <MotionContext.Provider value={host}><MotionRenderer program={program} /></MotionContext.Provider>;
}
