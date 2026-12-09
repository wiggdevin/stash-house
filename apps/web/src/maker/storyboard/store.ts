"use client";
/**
 * Storyboard view state the panel and the canvas overlay share (S1): the current shot of each board, and whether it
 * is playing. A module store (not context) because the panel lands in the inspector's slot and the overlay in world
 * space, under different React parents. Plus `useBoard`, the shots of a make kept current with the doc.
 */
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { frameChildren } from "@stash/doc";
import type { NativeNode } from "@stash/schema";
import type * as Y from "yjs";
import { readShots, reconcileBoard, type Shot } from "./model";

export interface BoardView {
  /** The shot being edited: the panel's fields, the strip and the canvas ring show it; a paused player shows it too. */
  current: string | null;
  playing: boolean;
  /** While playing, the shot under the playhead: marked apart from the edited shot ("Playing shot N", amber). */
  playingId: string | null;
}

const views = new Map<string, BoardView>();
const listeners = new Set<() => void>();
const EMPTY: BoardView = { current: null, playing: false, playingId: null };

let version = 0;
function emit() {
  version++;
  for (const l of listeners) l();
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => void listeners.delete(l);
}

export function boardView(makeId: string): BoardView {
  return views.get(makeId) ?? EMPTY;
}

export function setBoardView(makeId: string, patch: Partial<BoardView>) {
  const prev = boardView(makeId);
  const next = { ...prev, ...patch };
  if (next.current === prev.current && next.playing === prev.playing && next.playingId === prev.playingId) return;
  views.set(makeId, next);
  emit();
}

export function useBoardView(makeId: string | null): BoardView {
  return useSyncExternalStore(
    subscribe,
    () => (makeId ? boardView(makeId) : EMPTY),
    () => EMPTY,
  );
}

/** Every board's view (the canvas overlay rings each board's current shot). */
export function useBoardViews(): ReadonlyMap<string, BoardView> {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return views;
}

export interface Board {
  shots: Shot[];
  /** Each shot frame's native nodes (thumbnails and the player draw them). */
  kids: ReadonlyMap<string, NativeNode[]>;
}
const NO_BOARD: Board = { shots: [], kids: new Map() };

/**
 * The shots of `makeId` and their nodes, re-read after every doc change (the same object while nothing changed).
 * 3z W3: while a board is shown, each doc change (and the first render) is followed, after the change, by
 * `reconcileBoard`, which puts a board two peers edited at once back in order. Only clients with the board shown run it.
 */
export function useBoard(doc: Y.Doc, makeId: string | null): Board {
  useEffect(() => {
    if (!makeId) return;
    let queued = false;
    let alive = true;
    const run = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (alive) reconcileBoard(doc, makeId);
      });
    };
    run();
    doc.on("update", run);
    return () => {
      alive = false;
      doc.off("update", run);
    };
  }, [doc, makeId]);
  const sub = useCallback(
    (l: () => void) => {
      doc.on("update", l);
      return () => doc.off("update", l);
    },
    [doc],
  );
  const get = useMemo(() => {
    let last: { key: string; board: Board } | null = null;
    return () => {
      if (!makeId) return NO_BOARD;
      const shots = readShots(doc, makeId);
      const kids = new Map(shots.map((s) => [s.id, frameChildren(doc, s.id)]));
      const key = JSON.stringify([shots.map((s) => s.frame), [...kids.values()]]);
      if (last?.key !== key) last = { key, board: { shots, kids } };
      return last.board;
    };
  }, [doc, makeId]);
  return useSyncExternalStore(sub, get, () => NO_BOARD);
}
