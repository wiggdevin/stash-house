/**
 * The screens of one app make, their layers and links, re-read after every doc change (the same object while nothing
 * changed), for the app panel. Owner: A1.
 */
import { frameChildren, makeFrames } from "@stash/doc";
import type { FrameNode, NativeNode } from "@stash/schema";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { flowLinks, type BrokenLink, type FlowLink } from "./flow";

export interface Flow {
  /** Page order. */
  screens: FrameNode[];
  kids: ReadonlyMap<string, NativeNode[]>;
  links: FlowLink[];
  broken: BrokenLink[];
}
const NONE: Flow = { screens: [], kids: new Map(), links: [], broken: [] };

export function readFlow(doc: Y.Doc, makeId: string): Flow {
  const screens = makeFrames(doc, makeId).filter((f) => f.makeType === "app-screen");
  const kids = new Map(screens.map((s) => [s.id, frameChildren(doc, s.id)]));
  return { screens, kids, ...flowLinks(screens, kids) };
}

export function useFlow(doc: Y.Doc, makeId: string | null): Flow {
  const sub = useCallback(
    (l: () => void) => {
      doc.on("update", l);
      return () => doc.off("update", l);
    },
    [doc],
  );
  const get = useMemo(() => {
    let last: { key: string; flow: Flow } | null = null;
    return () => {
      if (!makeId) return NONE;
      const flow = readFlow(doc, makeId);
      const key = JSON.stringify([flow.screens, [...flow.kids.values()]]);
      if (last?.key !== key) last = { key, flow };
      return last.flow;
    };
  }, [doc, makeId]);
  return useSyncExternalStore(sub, get, () => NONE);
}
