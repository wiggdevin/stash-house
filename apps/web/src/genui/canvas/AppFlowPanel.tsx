"use client";
import { getFrame } from "@stash/doc";
import { useCallback, useMemo } from "react";
import type * as Y from "yjs";
import { AppFlowContext, type AppFlowHost } from "@/genui/lib/app/host";
import AppRenderer from "@/genui/lib/app/library";
import { readFlowMap } from "@/genui/lib/app/source";
import { useFlow } from "@/maker/app/use-flow";
import { useDocSnapshot } from "./useLivePanels";

export function AppFlowPanel({ doc, source, program, focusNodes }: { doc: Y.Doc; source: string; program: string; focusNodes?: (ids: readonly string[]) => void }) {
  const ids = useMemo(() => readFlowMap(source)?.frameIds ?? [], [source]);
  const read = useCallback(() => {
    for (const id of ids) {
      const f = getFrame(doc, id);
      if (f?.makeType === "app-screen") return { frameId: f.id, makeId: f.makeId ?? null };
    }
    return null;
  }, [doc, ids]);
  const anchor = useDocSnapshot(doc, read, null);
  const flow = useFlow(doc, anchor?.makeId ?? null);
  const host = useMemo<AppFlowHost>(() => {
    const links = new Map<string, number>();
    const to = new Map<string, Set<string>>();
    for (const l of flow.links) {
      links.set(l.fromFrameId, (links.get(l.fromFrameId) ?? 0) + 1);
      to.set(l.fromFrameId, (to.get(l.fromFrameId) ?? new Set()).add(l.toFrameId));
    }
    const order = new Map(flow.screens.map((s, i) => [s.id, i]));
    const targets = new Map([...to].map(([from, tIds]) => [from, [...tIds].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))]));
    const empty = anchor && !anchor.makeId ? "This screen has no flow yet." : undefined;
    return { screens: flow.screens, kids: flow.kids, links, targets, current: anchor?.frameId ?? "", empty, onFocus: focusNodes ? (id) => focusNodes([id]) : undefined };
  }, [flow, anchor?.frameId, anchor?.makeId, focusNodes]);
  return <AppFlowContext.Provider value={host}><AppRenderer program={program} /></AppFlowContext.Provider>;
}
