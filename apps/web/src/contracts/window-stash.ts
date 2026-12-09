/**
 * Agent hooks on `window.stash` (MCP is a later step). Owner: integrator.
 * `library` is installed by builder A, `canvas` by builder C. Every method is JSON in, JSON out.
 */
import type { Board, ItemKind, ItemSummary, StashItem } from "@stash/schema";

export interface StashLibraryAgent {
  search(q: string, opts?: { kind?: ItemKind; board?: string; limit?: number }): Promise<ItemSummary[]>;
  item(id: string): Promise<StashItem | null>;
  boards(): Promise<Board[]>;
  open(id: string): void;
  /** Ids of currently selected grid tiles. */
  selection(): string[];
}

export interface StashCanvasAgent {
  canvasId(): string | null;
  /** Places an item; returns the node id. Uses origin `agent:<name>`. */
  place(itemId: string, at?: { x: number; y: number }, opts?: { part?: string | null; display?: "card" | "sheet" }): string;
  move(nodeIds: string[], dx: number, dy: number): void;
  setView(nodeId: string, view: Record<`view${string}`, unknown>): void;
  explode(nodeId: string): string[];
  remove(nodeIds: string[]): void;
  nodes(): { id: string; itemId: string; itemKind: ItemKind; x: number; y: number; width: number; height: number }[];
  viewport(): { x: number; y: number; zoom: number };
}

export interface StashWindowApi {
  version: 1;
  library?: StashLibraryAgent;
  canvas?: StashCanvasAgent;
}

declare global {
  interface Window {
    stash?: StashWindowApi;
  }
}

/** Install one half without clobbering the other. */
export function installStashApi(part: Partial<Omit<StashWindowApi, "version">>): void {
  if (typeof window === "undefined") return;
  window.stash = { version: 1, ...window.stash, ...part };
}
