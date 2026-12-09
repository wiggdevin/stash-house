import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
/**
 * What the agent takes as inspiration for one message (owner: Agent-A). Devin's complaint (2026-12-07): items he put on
 * the board were not used when he asked the chat. The server now builds the focus itself:
 *   canvas scope: the items behind the selected nodes, else every item node on the canvas (read from the sync server)
 *   library scope: the selected items, else the board Devin is looking at (context.boardId)
 * and sends a capped digest (id, kind, title, colours, typefaces, tags) inside the untrusted context block.
 * The same pass builds the set of items the run may send to an image provider: the selection, every item on this
 * canvas, every item on the context board, plus results the run makes (jobs.ts adds those). A source outside it is
 * re-checked once against the canvas (refresh), without the nodes this conversation's agent placed itself, so the
 * agent cannot place an arbitrary library item and then remix it. Mock placeholders (placeholders.ts) are never in the
 * digest or the set.
 */
import { frameChildren, listFrames, listItemNodes } from "@stash/doc";
import type { AgentInspiration, ChatRequest, ItemSummary } from "@stash/schema";
import { findBoard, findSummary, listItems } from "@/library/server/catalog";
import { withCanvasPeer, openCanvasPeerGrant, runCanvasPeerGrant } from "./canvas-peer";
import { realItems, realSourceSet } from "./placeholders";

export const DIGEST_MAX_ROWS = 40;
export const DIGEST_MAX_CHARS = 6000;
/** Board items that join the allowed source set (a board can be large; past this the agent pages with get_board). */
const BOARD_ALLOWED_MAX = 1000;

export interface CanvasEntry {
  nodeId: string;
  itemId: string;
  createdBy: string | null;
}

/** Item nodes and frame layers of a canvas: finished ones only (a running generation placeholder is not an item yet). */
export type CanvasReader = (canvasId: string) => Promise<CanvasEntry[]>;

export const readCanvasEntries =
  (timeoutMs: number, runId?:string): CanvasReader =>
  async (canvasId) => {
    const grant=runId?runCanvasPeerGrant(runId,canvasId):openCanvasPeerGrant(canvasId);
    return withCanvasPeer(
      grant.documentName,
      (doc) => [
        ...listItemNodes(doc)
          .filter((n) => !n.genStatus || n.genStatus === "success")
          .map((n) => ({ nodeId: n.id, itemId: n.itemId, createdBy: n.createdBy ?? null })),
        // Library images placed as layers inside a maker frame are on the canvas too (QA 2026-12-09: the agent refused to reuse one).
        ...listFrames(doc).flatMap((f) =>
          frameChildren(doc, f.id).flatMap((n) => (n.type === "layer" ? [{ nodeId: n.id, itemId: n.itemId, createdBy: n.createdBy ?? null }] : [])),
        ),
      ],
      { timeoutMs, token:grant.token },
    );
  };

export interface DigestRow {
  id: string;
  kind: string;
  title: string;
  colors: string[];
  typefaces: string[];
  tags: string[];
}

export interface Inspiration {
  chip: AgentInspiration;
  /** Goes into <untrusted_context> as `inspiration`; null when nothing is in focus. */
  digest: { source: AgentInspiration["source"]; total: number; shown: number; note: string; board?: { id: string; title: string }; items: DigestRow[] } | null;
  /** Items the run may send to an image provider. */
  allowed: Set<string>;
  /** Re-read the canvas (without this conversation's own agent nodes) and add its items; null in library scope. */
  refresh: ((allowed: Set<string>) => Promise<void>) | null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function row(s: ItemSummary): DigestRow {
  return {
    id: s.id,
    kind: s.kind,
    title: clip(s.title, 80),
    colors: s.colors.slice(0, 5),
    typefaces: s.typefaces.slice(0, 3).map((t) => clip(t, 40)),
    tags: s.tags.slice(0, 6).map((t) => clip(t, 30)),
  };
}

/** Summaries for the ids in order, at most DIGEST_MAX_ROWS rows and about DIGEST_MAX_CHARS of JSON. */
export function digestRows(storeScope: StoreScope, ids: readonly string[]): DigestRow[] {
  const rows: DigestRow[] = [];
  let chars = 0;
  for (const id of ids) {
    if (rows.length >= DIGEST_MAX_ROWS) break;
    const s = findSummary(id, scopedStore(storeScope));
    if (!s) continue;
    const r = row(s);
    const n = JSON.stringify(r).length;
    if (chars + n > DIGEST_MAX_CHARS) break;
    chars += n;
    rows.push(r);
  }
  return rows;
}

const unique = (ids: Iterable<string>) => [...new Set(ids)];

const NOTES: Record<AgentInspiration["source"], string> = {
  selection: "The items Devin selected: the references for this message.",
  canvas: "Nothing is selected, so every item on this canvas is a reference for this message. get_canvas has positions; view_items shows the images.",
  board: "Devin is on this board; its items are the references for this message. get_board pages through the rest; view_items shows the images.",
  items: "The items Devin selected in the library: the references for this message.",
  none: "",
};

function inspirationOf(storeScope: StoreScope, source: AgentInspiration["source"], all: string[], extra: Partial<AgentInspiration> = {}): Pick<Inspiration, "chip" | "digest"> {
  const focus = realItems(storeScope, all);
  const items = digestRows(storeScope, focus);
  const chip: AgentInspiration = { source: items.length ? source : "none", count: items.length, total: items.length ? focus.length : 0, ...extra };
  const digest = items.length
    ? { source, total: focus.length, shown: items.length, note: `${NOTES[source]}${focus.length > items.length ? ` The digest shows ${items.length} of ${focus.length}.` : ""}`, items }
    : null;
  return { chip, digest };
}

/** All item ids on a board, up to BOARD_ALLOWED_MAX. */
function boardItemIds(storeScope: StoreScope, boardId: string): string[] {
  return listItems({ board: boardId, limit: BOARD_ALLOWED_MAX }, scopedStore(storeScope)).items.map((s) => s.id);
}

export async function buildInspiration(storeScope: StoreScope, req: ChatRequest, o: { agentOrigin: string; readCanvas: CanvasReader }): Promise<Inspiration> {
  const ctx = req.context;
  const allowed = realSourceSet(storeScope, ctx.itemIds);
  // Maker layer: tray picks (role background | component) are references too, when they resolve.
  for (const p of ctx.picks ?? []) if (findSummary(p.itemId, scopedStore(storeScope))) allowed.add(p.itemId);

  if (req.scope.type === "canvas") {
    const canvasId = req.scope.canvasId;
    let entries: CanvasEntry[] | null = null;
    try {
      entries = await o.readCanvas(canvasId);
    } catch {
      entries = null; // the sync server is down: the client's selection still counts
    }
    const refresh = async (set: Set<string>) => {
      const now = await o.readCanvas(canvasId);
      for (const e of now) if (e.createdBy !== o.agentOrigin) set.add(e.itemId);
    };
    const selectedNodes = new Set(ctx.selectedNodeIds);
    if (!entries) {
      const { chip, digest } = inspirationOf(storeScope, "selection", unique(ctx.itemIds));
      if (digest) digest.note += " (The canvas could not be read; call get_canvas.)";
      return { chip, digest, allowed, refresh };
    }
    // Same rule as the refresh: items this conversation's agent placed do not become sources on a later turn.
    for (const e of entries) if (e.createdBy !== o.agentOrigin || selectedNodes.has(e.nodeId)) allowed.add(e.itemId);
    const picked = unique(entries.filter((e) => selectedNodes.has(e.nodeId)).map((e) => e.itemId));
    const { chip, digest } = picked.length ? inspirationOf(storeScope, "selection", picked) : inspirationOf(storeScope, "canvas", unique(entries.map((e) => e.itemId)));
    return { chip, digest, allowed, refresh };
  }

  const board = ctx.boardId ? findBoard(ctx.boardId, scopedStore(storeScope)) : null;
  if (board) for (const id of boardItemIds(storeScope, board.id)) allowed.add(id);
  const selected = unique(ctx.itemIds).filter((id) => findSummary(id, scopedStore(storeScope)));
  if (selected.length) {
    const r = inspirationOf(storeScope, "items", selected);
    return { ...r, allowed, refresh: null };
  }
  if (board) {
    // Mocks are dropped before the digest rows are cut, and the totals count real items only (Neon review NIT 1).
    // Past BOARD_ALLOWED_MAX the unread rest is counted as listed.
    const listed = listItems({ board: board.id, limit: BOARD_ALLOWED_MAX }, scopedStore(storeScope));
    const ids = listed.items.map((s) => s.id);
    const r = inspirationOf(storeScope, "board", ids, { boardId: board.id, boardTitle: clip(board.title, 80) });
    const total = realItems(storeScope, ids).length + Math.max(0, listed.total - ids.length);
    r.chip.total = r.chip.count ? total : 0;
    if (r.digest) {
      r.digest.total = total;
      r.digest.note = `${NOTES.board}${total > r.digest.shown ? ` The digest shows ${r.digest.shown} of ${total}.` : ""}`;
    }
    if (r.digest) r.digest.board = { id: board.id, title: clip(board.title, 80) };
    return { ...r, allowed, refresh: null };
  }
  return { chip: { source: "none", count: 0, total: 0 }, digest: null, allowed, refresh: null };
}
