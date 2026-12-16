"use client";
/**
 * Host of a FlowMap (integrator W3 c), pinned on the canvas or shown in a chat turn with a canvas open. It follows the
 * make of the first screen the source names that is still on the canvas, so state variants added after the pin show
 * too, and a tile frames its screen (CanvasHost focusNodes, `app.focusScreen` in the spec). No state, no writes.
 */
import { getFrame } from "@stash/doc";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { AppFlowContext, type AppFlowHost } from "@/genui/lib/app/host";
import AppRenderer from "@/genui/lib/app/library";
import { readFlowMap } from "@/genui/lib/app/source";
import { useFlow } from "@/maker/app/use-flow";

/** The first named frame that is still an app screen, with its make (or null). */
export function flowAnchor(doc: Y.Doc, frameIds: readonly string[]): { frameId: string; makeId: string | null } | null {
  for (const id of frameIds) {
    const f = getFrame(doc, id);
    if (f?.makeType === "app-screen") return { frameId: f.id, makeId: f.makeId ?? null };
  }
  return null;
}

export function AppFlowPanel({ doc, source, program, focusNodes }: { doc: Y.Doc; source: string; program: string; focusNodes?: (ids: readonly string[]) => void }) {
  const ids = useMemo(() => readFlowMap(source)?.frameIds ?? [], [source]);
  const sub = useCallback(
    (l: () => void) => {
      doc.on("update", l);
      return () => doc.off("update", l);
    },
    [doc],
  );
  const anchorKey = useSyncExternalStore(
    sub,
    () => JSON.stringify(flowAnchor(doc, ids)),
    () => "null",
  );
  const anchor = JSON.parse(anchorKey) as ReturnType<typeof flowAnchor>;
  const flow = useFlow(doc, anchor?.makeId ?? null);
  const host = useMemo<AppFlowHost>(() => {
    const links = new Map<string, number>();
    const to = new Map<string, Set<string>>();
    for (const l of flow.links) {
      links.set(l.fromFrameId, (links.get(l.fromFrameId) ?? 0) + 1);
      to.set(l.fromFrameId, (to.get(l.fromFrameId) ?? new Set()).add(l.toFrameId));
    }
    const order = new Map(flow.screens.map((s, i) => [s.id, i]));
    const targets = new Map([...to].map(([from, ids]) => [from, [...ids].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))]));
    // A named screen with no make yet (an agent's create_frame) is on the canvas: it has no flow until it gets one.
    const empty = anchor && !anchor.makeId ? "This screen has no flow yet." : undefined;
    return { screens: flow.screens, kids: flow.kids, links, targets, current: anchor?.frameId ?? "", empty, onFocus: focusNodes ? (id) => focusNodes([id]) : undefined };
  }, [flow, anchor?.frameId, anchor?.makeId, focusNodes]);
  return (
    <AppFlowContext.Provider value={host}>
      <AppRenderer program={program} />
    </AppFlowContext.Provider>
  );
}
