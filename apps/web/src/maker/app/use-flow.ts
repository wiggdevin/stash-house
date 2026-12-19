import { frameChildren, makeFrames } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { flowLinks, type BrokenLink, type FlowLink } from "./flow";

export interface Flow { screens: FrameNode[]; kids: ReadonlyMap<string, NativeNode[]>; links: FlowLink[]; broken: BrokenLink[] }
const NONE: Flow = { screens: [], kids: new Map(), links: [], broken: [] };

export function readFlow(doc: Y.Doc, makeId: string): Flow {
  const screens = makeFrames(doc, makeId).filter((f) => f.makeType === "app-screen");
  const kids = new Map(screens.map((s) => [s.id, frameChildren(doc, s.id)]));
  return { screens, kids, ...flowLinks(screens, kids) };
}

export function useFlow(doc: Y.Doc, makeId: string | null): Flow {
  const sub = useCallback((l: () => void) => (doc.on("update", l), () => doc.off("update", l)), [doc]);
  const get = useMemo(() => {
    let last: { key: string; flow: Flow } | null = null;
    return () => {
      if (!makeId) return NONE;
      const flow = readFlow(doc, makeId), key = JSON.stringify([flow.screens, [...flow.kids.values()]]);
      return (last?.key === key ? last : (last = { key, flow })).flow;
    };
  }, [doc, makeId]);
  return useSyncExternalStore(sub, get, () => NONE);
}
