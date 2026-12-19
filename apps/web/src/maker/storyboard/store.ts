"use client";
import { frameChildren } from "@stash/doc";
import type { NativeNode } from "@stash/schema";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type * as Y from "yjs";
import { readShots, reconcileBoard, type Shot } from "./model";

export interface BoardView { current: string | null; playing: boolean; playingId: string | null }
export interface Board { shots: Shot[]; kids: ReadonlyMap<string, NativeNode[]> }

const views = new Map<string, BoardView>(), listeners = new Set<() => void>();
const EMPTY: BoardView = { current: null, playing: false, playingId: null };
const NO_BOARD: Board = { shots: [], kids: new Map() };
let version = 0;

const subscribe = (l: () => void) => { listeners.add(l); return () => void listeners.delete(l); };
export const boardView = (makeId: string): BoardView => views.get(makeId) ?? EMPTY;

export function setBoardView(makeId: string, patch: Partial<BoardView>) {
  const prev = boardView(makeId), next = { ...prev, ...patch };
  if (next.current === prev.current && next.playing === prev.playing && next.playingId === prev.playingId) return;
  views.set(makeId, next);
  version++;
  listeners.forEach((l) => l());
}

export const useBoardView = (makeId: string | null): BoardView => useSyncExternalStore(subscribe, () => (makeId ? boardView(makeId) : EMPTY), () => EMPTY);
export function useBoardViews(): ReadonlyMap<string, BoardView> {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return views;
}

export function useBoard(doc: Y.Doc, makeId: string | null): Board {
  useEffect(() => {
    if (!makeId) return;
    let queued = false, alive = true;
    const run = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => { queued = false; if (alive) reconcileBoard(doc, makeId); });
    };
    run();
    doc.on("update", run);
    return () => { alive = false; doc.off("update", run); };
  }, [doc, makeId]);
  const sub = useCallback((l: () => void) => { doc.on("update", l); return () => doc.off("update", l); }, [doc]);
  const get = useMemo(() => {
    let last: { key: string; board: Board } | null = null;
    return () => {
      if (!makeId) return NO_BOARD;
      const shots = readShots(doc, makeId), kids = new Map(shots.map((s) => [s.id, frameChildren(doc, s.id)]));
      const key = JSON.stringify([shots.map((s) => s.frame), [...kids.values()]]);
      if (last?.key !== key) last = { key, board: { shots, kids } };
      return last.board;
    };
  }, [doc, makeId]);
  return useSyncExternalStore(sub, get, () => NO_BOARD);
}
