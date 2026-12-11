"use client";
/**
 * Frames and their native nodes (text, layer, shape, swatch), re-read when maker artboards change. Item nodes stay in
 * useItemNodes: CanvasAgentLayer and the "N items" chip count items only.
 */
import { frameChildren, listFrames, root } from "@stash/doc";
import { isNativeNodeType, type FrameNode, type MakerNode, type NativeNode } from "@stash/schema";
import { useMemo, useRef, useSyncExternalStore } from "react";
import * as Y from "yjs";

export interface MakerNodes {
  /** Back to front. */
  frames: FrameNode[];
  /** Each frame's layers, back to front. */
  children: Map<string, NativeNode[]>;
  byId: Map<string, MakerNode>;
}

export const EMPTY_MAKER: MakerNodes = { frames: [], children: new Map(), byId: new Map() };

export function readMakerNodes(doc: Y.Doc): MakerNodes {
  const frames = listFrames(doc);
  if (!frames.length) return EMPTY_MAKER;
  const children = new Map<string, NativeNode[]>();
  const byId = new Map<string, MakerNode>();
  for (const f of frames) {
    byId.set(f.id, f);
    const kids = frameChildren(doc, f.id);
    children.set(f.id, kids);
    for (const k of kids) byId.set(k.id, k);
  }
  return { frames, children, byId };
}

/** Same snapshot unless something maker-shaped changed, so item-only updates do not redraw frames. */
const same = (a: MakerNodes, b: MakerNodes) => a === b || JSON.stringify([...a.byId.values()]) === JSON.stringify([...b.byId.values()]);

export function useMakerNodes(doc: Y.Doc | null): MakerNodes {
  const cache = useRef<{ doc: Y.Doc | null; nodes: MakerNodes }>({ doc: null, nodes: EMPTY_MAKER });
  const store = useMemo(() => {
    const refresh = () => {
      if (!doc) return false;
      const next = readMakerNodes(doc);
      if (cache.current.doc === doc && same(cache.current.nodes, next)) return false;
      cache.current = { doc, nodes: next };
      return true;
    };
    return {
      subscribe(cb: () => void) {
        if (!doc) return () => {};
        const artboards: Y.AbstractType<any> = root(doc, "artboards");
        const onUpdate = (_update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
          const makerChanged = transaction.changedParentTypes.get(artboards)?.some(({ target }) => {
            // An event on the root may add, replace or remove a frame or its children.
            if (target === artboards) return true;
            let node: Y.AbstractType<unknown> = target;
            while (node.parent && node.parent !== artboards) node = node.parent;
            if (!(node instanceof Y.Map)) return false;
            const type = node.get("type");
            const id = node.get("id");
            // Membership changes can turn a layer into a card in the same map.
            return type === "frame" || isNativeNodeType(type) || (typeof id === "string" && cache.current.nodes.byId.has(id));
          });
          if (makerChanged && refresh()) cb();
        };
        doc.on("update", onUpdate);
        if (refresh()) cb();
        return () => doc.off("update", onUpdate);
      },
      read() {
        if (!doc) return EMPTY_MAKER;
        if (cache.current.doc !== doc) cache.current = { doc, nodes: readMakerNodes(doc) };
        return cache.current.nodes;
      },
    };
  }, [doc]);
  return useSyncExternalStore(store.subscribe, store.read, () => EMPTY_MAKER);
}
