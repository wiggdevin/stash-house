/**
 * Agent hooks on `window.stash` (MCP is a later step). Owner: integrator.
 * `library` is installed by builder A, `canvas` by builder C. Every method is JSON in, JSON out.
 */
import type { Board, ItemKind, ItemSummary, ReferenceRole, StashItem } from "@stash/schema";
import type { GroupInfo } from "@stash/doc";

export interface StashLibraryAgent {
  search(q: string, opts?: { kind?: ItemKind; board?: string; limit?: number }): Promise<ItemSummary[]>;
  item(id: string): Promise<StashItem | null>;
  boards(): Promise<Board[]>;
  open(id: string): void;
  /** Ids of currently selected grid tiles. */
  selection(): string[];
}

/** Requested ids only, deduplicated. Unchanged includes locked targets and no-ops. */
export type CanvasWrite = { changed: string[]; missing: string[]; unchanged: string[] };

export interface CanvasScriptNode {
  part?: string | null;
  view?: Record<string, unknown>;
  kind: "item" | "frame" | "layer" | "shape" | "text" | "swatch";
  id: string;
  parentId: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  name?: string;
  itemId?: string;
  mediaKind?: string;
  fit?: string;
}

export interface StashCanvasAgent {
  canvasId(): string | null;
  /** Open the chat with an unsent draft. */
  openChat(text: string): void;
  /** Always await the id, including cached items. Example: await c.explode(await c.place(itemId)). */
  place(itemId: string, at?: { x: number; y: number }, opts?: { part?: string | null; display?: "card" | "sheet" }): Promise<string>;
  move(nodeIds: string[], dx: number, dy: number): CanvasWrite;
  setView(nodeId: string, view: Record<`view${string}`, unknown>): CanvasWrite;
  /** Wait for the item and return the attached part ids. */
  explode(nodeId: string): Promise<string[]>;
  remove(nodeIds: string[]): CanvasWrite;
  /**
   * Item nodes. `parentId`: the group (section) id, the source item node for an attached part, or null. The note and
   * role are present only when set.
   */
  nodes(): {
    id: string;
    itemId: string;
    itemKind: ItemKind;
    part: string | null;
    view: Record<string, unknown>;
    x: number;
    y: number;
    width: number;
    height: number;
    parentId: string | null;
    referenceNote?: string;
    referenceRole?: ReferenceRole;
  }[];
  /** World-space centres and displayed dimensions. A layer's parent is its frame. */
  nodes(options: { frames: true }): CanvasScriptNode[];
  viewport(): { x: number; y: number; zoom: number };
  /** Set (string, role), keep (omitted) or clear (null) the note and role of an item node or a media layer. */
  setReference(nodeId: string, patch: { referenceNote?: string | null; referenceRole?: ReferenceRole | null }): CanvasWrite;
  /** Every group: id, name, bounds (centre x/y as left/top, width, height), member ids, locked, autoFitEnabled. */
  groups(): GroupInfo[];
  /** Wrap nodes in a new group that fits them; returns the group id. */
  group(nodeIds: string[], name?: string): string;
  renameGroup(groupId: string, name: string): CanvasWrite;
  /** Move nodes into a group, between groups, or out of every group (null). Returns the ids whose group changed. */
  setGroup(nodeIds: string[], groupId: string | null): string[];
  /** Show another library item in node `nodeId`, keeping its place, group, note and role. Reads the item from the server first. */
  replaceMember(nodeId: string, itemId: string): Promise<string>;
  /** Dissolve a group; its members stay. Returns the member ids. */
  ungroup(groupId: string): string[];
}

export interface StashWindowApi {
  version: 1;
  /** Installed alongside canvas while a document is open. */
  help?(): Record<string, { signature: string; use: string }>;
  report?(body: {
    kind: "blocked" | "difficult" | "workaround" | "bug" | "idea";
    feature: string;
    what: string;
    idea: string;
    severity?: "low" | "medium" | "high";
    agent?: string;
    model?: string;
  }): Promise<string>;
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
