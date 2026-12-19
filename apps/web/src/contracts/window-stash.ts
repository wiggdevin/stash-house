import type { Board, ItemKind, ItemSummary, ReferenceRole, StashItem } from "@stash/schema";
import type { GroupInfo } from "@stash/doc";

type CanvasWrite = { changed: string[]; missing: string[]; unchanged: string[] };
export interface StashLibraryAgent {
  search(q: string, opts?: { kind?: ItemKind; board?: string; limit?: number }): Promise<ItemSummary[]>;
  item(id: string): Promise<StashItem | null>;
  boards(): Promise<Board[]>;
  open(id: string): void;
  selection(): string[];
}
export interface CanvasScriptNode {
  part?: string | null; view?: Record<string, unknown>; kind: "item" | "frame" | "layer" | "shape" | "text" | "swatch";
  id: string; parentId: string | null; x: number; y: number; width: number; height: number;
  name?: string; itemId?: string; mediaKind?: string; fit?: string;
}
export interface StashCanvasAgent {
  canvasId(): string | null;
  openChat(text: string): void;
  place(itemId: string, at?: { x: number; y: number }, opts?: { part?: string | null; display?: "card" | "sheet" }): Promise<string>;
  move(nodeIds: string[], dx: number, dy: number): CanvasWrite;
  setView(nodeId: string, view: Record<`view${string}`, unknown>): CanvasWrite;
  explode(nodeId: string): Promise<string[]>;
  remove(nodeIds: string[]): CanvasWrite;
  nodes(): { id: string; itemId: string; itemKind: ItemKind; part: string | null; view: Record<string, unknown>; x: number; y: number; width: number; height: number; parentId: string | null; referenceNote?: string; referenceRole?: ReferenceRole }[];
  nodes(options: { frames: true }): CanvasScriptNode[];
  viewport(): { x: number; y: number; zoom: number };
  setReference(nodeId: string, patch: { referenceNote?: string | null; referenceRole?: ReferenceRole | null }): CanvasWrite;
  groups(): GroupInfo[];
  group(nodeIds: string[], name?: string): string;
  renameGroup(groupId: string, name: string): CanvasWrite;
  setGroup(nodeIds: string[], groupId: string | null): string[];
  replaceMember(nodeId: string, itemId: string): Promise<string>;
  ungroup(groupId: string): string[];
}
export interface StashWindowApi {
  version: 1;
  help?(): Record<string, { signature: string; use: string }>;
  report?(body: { kind: "blocked" | "difficult" | "workaround" | "bug" | "idea"; feature: string; what: string; idea: string; severity?: "low" | "medium" | "high"; agent?: string; model?: string }): Promise<string>;
  library?: StashLibraryAgent;
  canvas?: StashCanvasAgent;
}
declare global { interface Window { stash?: StashWindowApi; } }
export function installStashApi(part: Partial<Omit<StashWindowApi, "version">>): void {
  if (typeof window === "undefined") return;
  window.stash = { version: 1, ...window.stash, ...part };
}
