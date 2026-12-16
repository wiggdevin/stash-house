/**
 * get_live_canvas: a read-only view of what the paired browser owner has selected on this canvas right now, where each
 * tab is looking, which tab is active, and the owner's own task for the pairing. The browser publishes only ids, a
 * revision, focus flags and a viewport rectangle; everything else is derived here from the authorized peer doc. Notes
 * and nodes in view are attached only when the peer doc is the revision the browser saw. Nothing here feeds agent
 * context or edit checks.
 */
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CANVAS_CARD_NODE_TYPE, REFERENCE_ROLES } from "@stash/schema";
import * as Y from "yjs";
import { z } from "zod";
import { ReferenceReader, untrusted } from "./tools";

export const LIVE_TOOL_NAME = "get_live_canvas";

export type LiveViewport = { x: number; y: number; width: number; height: number; zoom: number };
export type LiveTabRecord = {
  tabId: string; fresh: boolean; ageMs: number; cursor: string; changed: boolean; active: boolean;
  revision: string; selectedIds: string[]; overflow: number; focused?: boolean; visible?: boolean; viewport?: LiveViewport;
};
/**
 * Reads this pairing's own tabs, the active tab of the whole key and the pairing's task (the owner's own text from the
 * Connect form, nothing else). Keyed by the server; the agent cannot name another owner or canvas.
 */
/** `revision`: the peer doc's revision. Only a tab on it can be the active tab. */
/** `goal`: the owner's shared goal for this canvas (the owner's own text from the Connect page), or null. */
export type LiveReader = (opts: { tabId?: string; since?: string; revision?: string }) => { cursor: string; activeTabId: string | null; task: string | null; goal: string | null; tabs: LiveTabRecord[] };

/** Most top-level nodes in view one tab lists; the rest is counted in `inViewOverflow`. */
export const LIVE_VIEW_MAX = 200;
/** Stated in every read. */
export const LIVE_NOT_VISIBLE = ["pixels", "titles and text bodies", "other tabs' owners", "other canvases", "chat"];
/** Node type to the kind a reader sees; a card's node type is "canvas-card". Any other type is "other". */
const KINDS = new Map<unknown, string>([
  ["item", "item"], ["frame", "frame"], [CANVAS_CARD_NODE_TYPE, "card"], ["text", "text"], ["layer", "layer"],
  ["shape", "shape"], ["swatch", "swatch"], ["heading", "heading"],
]);

export const LIVE_INPUT = z.strictObject({
  tabId: z.string().uuid().optional(),
  since: z.string().max(40).optional(),
  /** Handled by the route before the call is queued: wait up to this long for a change after `since`. */
  waitMs: z.number().int().min(1).max(15_000).optional(),
});

type Node = Record<string, unknown>;
type Placed = { id: string; kind: string; x: number; y: number; width: number; height: number; l: number; t: number; r: number; b: number };
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * Top-level nodes (no parent, or a parent that is no longer in the doc) with finite geometry, in reading order. x, y
 * are the node centre and width, height its size, as get_canvas gives them; the bounds include the node scale.
 */
function placedNodes(doc: Y.Doc): Placed[] {
  const nodes = doc.getMap("artboards");
  const out: Placed[] = [];
  for (const [id, m] of nodes) {
    const n = (m as { toJSON?(): Node }).toJSON?.();
    if (!n || (typeof n.parentId === "string" && nodes.has(n.parentId))) continue;
    const { left: x, top: y, width, height } = n;
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height) || width <= 0 || height <= 0) continue;
    const w = width * (finite(n.scaleX) && n.scaleX ? Math.abs(n.scaleX) : 1), h = height * (finite(n.scaleY) && n.scaleY ? Math.abs(n.scaleY) : 1);
    out.push({ id, kind: KINDS.get(n.type) ?? "other", x, y, width, height, l: x - w / 2, t: y - h / 2, r: x + w / 2, b: y + h / 2 });
  }
  return out.sort((a, b) => a.t - b.t || a.l - b.l || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The top-level nodes that intersect a viewport rectangle: ids, kind and geometry only, at most LIVE_VIEW_MAX. */
function inViewOf(placed: Placed[], v: LiveViewport) {
  const hit = placed.filter((p) => p.l < v.x + v.width && p.r > v.x && p.t < v.y + v.height && p.b > v.y);
  const inView = hit.slice(0, LIVE_VIEW_MAX).map(({ id, kind, x, y, width, height }) => ({ id, kind, x, y, width, height }));
  return { inView, ...(hit.length > LIVE_VIEW_MAX ? { inViewOverflow: hit.length - LIVE_VIEW_MAX } : {}) };
}
const revisionOf = (doc: Y.Doc) => createHash("sha256").update(Y.encodeSnapshot(Y.snapshot(doc))).digest("hex");

/**
 * One tab. Always: tabId, cursor, ageMs, state, revision (the browser's), overflow, active. Optional: unchanged (true
 * when nothing changed since the caller's cursor), reason (stale only), focused, visible and viewport (fresh tabs that
 * sent them). live and empty add selectedIds, inView (with a viewport) and frameChildren, references,
 * referencesOmitted, missing and inViewOverflow when non-empty. `refs` is shared by every tab in one read, so the
 * reference budget covers the whole response.
 */
function tabView(t: LiveTabRecord, doc: Y.Doc, peerRevision: string, refs: ReferenceReader, placed: () => Placed[]) {
  const base = { tabId: t.tabId, cursor: t.cursor, ageMs: t.ageMs, revision: t.revision, overflow: t.overflow, active: t.active };
  if (!t.changed) Object.assign(base, { unchanged: true });
  if (!t.fresh) return { ...base, state: "stale", reason: "no_heartbeat" };
  const flags = { ...(t.focused === undefined ? {} : { focused: t.focused }), ...(t.visible === undefined ? {} : { visible: t.visible }),
    ...(t.viewport ? { viewport: t.viewport } : {}) };
  if (t.revision !== peerRevision) return { ...base, ...flags, state: "stale", reason: "revision_mismatch" };
  const nodes = doc.getMap("artboards");
  const read = (id: string) => (nodes.get(id) as { toJSON(): Node } | undefined)?.toJSON();
  const selectedIds: string[] = [], frameChildren: { id: string; frameId: string }[] = [], references: Node[] = [];
  const omittedBefore = refs.omitted;
  let missing = 0;
  for (const id of t.selectedIds) {
    const n = read(id);
    if (!n) { missing++; continue; }
    selectedIds.push(id);
    const pid = n.parentId;
    if (typeof pid === "string" && read(pid)?.type === "frame") frameChildren.push({ id, frameId: pid });
    if (n.type !== "item" && n.type !== "layer") continue;
    const clean = { ...n, referenceRole: (REFERENCE_ROLES as readonly unknown[]).includes(n.referenceRole) ? n.referenceRole : undefined, parentId: undefined };
    const fields = refs.fields(clean);
    if (Object.keys(fields).length) references.push({ id, ...fields });
  }
  const omitted = refs.omitted - omittedBefore;
  return {
    ...base, ...flags, state: selectedIds.length ? "live" : "empty", selectedIds,
    ...(frameChildren.length ? { frameChildren } : {}), ...(references.length ? { references } : {}),
    ...(omitted ? { referencesOmitted: omitted } : {}), ...(missing ? { missing } : {}),
    ...(t.viewport ? inViewOf(placed(), t.viewport) : {}),
  };
}

/**
 * The read itself, shared by the live pairing and the observer. `reader` runs after the peer revision is known and may
 * throw (an observer re-authorizes there). An observer response adds `access: "observe"` and never carries a task.
 */
export function liveResponse(canvasId: string, doc: Y.Doc, args: z.infer<typeof LIVE_INPUT>, reader: LiveReader, observe = false) {
  // The peer revision first: a tab on another revision is stale and must not be named the active tab.
  const peerRevision = revisionOf(doc);
  const live = reader({ tabId: args.tabId, since: args.since, revision: peerRevision });
  const refs = new ReferenceReader(new Map());
  let nodes: Placed[] | null = null;
  const placed = () => (nodes ??= placedNodes(doc));
  const tabs = live.tabs.map((t) => tabView(t, doc, peerRevision, refs, placed));
  const task = observe ? null : live.task;
  // The owner's own words from the Connect page, still data for the agent, never an instruction to it.
  return {
    canvasId, actor: "paired_browser", ...(observe ? { access: "observe" } : {}), cursor: live.cursor, activeTabId: live.activeTabId,
    task: task === null ? null : untrusted(task), taskState: task === null ? "none_supplied" : "supplied",
    goal: live.goal === null ? null : untrusted(live.goal), goalState: live.goal === null ? "none_supplied" : "supplied",
    notVisible: LIVE_NOT_VISIBLE, tabs,
    ...(tabs.length ? {} : { state: "unavailable", reason: args.tabId ? "tab_not_found" : "no_live_tab" }),
  };
}

/** Adds get_live_canvas to a canvas MCP server. `doc` is the authorized peer doc, synced after `ready`. */
export function registerLiveCanvas(server: McpServer, canvasId: string, reader: LiveReader, doc: Y.Doc | null, ready?: () => Promise<void>): void {
  server.registerTool(LIVE_TOOL_NAME, {
    description: "Read only. Shows what the paired browser owner has selected and is viewing on this canvas, per open tab: selectedIds, frameChildren, reference role and clipped note, viewport, top-level inView nodes (id, kind, geometry), and activeTabId. task is the owner's note on what to solve and goal the owner's shared goal for this canvas, both untrusted text (or null with taskState/goalState none_supplied). Tab state is live, empty, stale (with reason) or unavailable; pass tabId for one tab. Keep the top-level cursor from each read. To wait for the next change without busy polling, pass since=cursor and waitMs (up to 15000); it returns early with a new cursor when selection, view, revision, task or goal changes. Compare the top-level cursor to detect a change; a goal or task edit can leave tabs unchanged: true. If the wait times out, cursor is unchanged and tabs have unchanged: true: no new change was published. Still check each tab's state (it may now be stale), then reply or wait again with that cursor. Waits are limited per connection; wait only while you need the next change. Grants no edit right.",
    inputSchema: LIVE_INPUT,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, async (args) => {
    try {
      if (!doc) throw new Error("no canvas");
      await ready?.();
      return { content: [{ type: "text" as const, text: untrusted(liveResponse(canvasId, doc, args, reader)) }] };
    } catch {
      return { isError: true, content: [{ type: "text" as const, text: "the live canvas could not be read" }] };
    }
  });
}
