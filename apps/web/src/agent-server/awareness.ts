/**
 * Chat awareness (Spec 1B, 1C, 1D; owner: Agent-A). Data the run context carries so the agent knows where it is,
 * without any rule text: the library, the canvas, the caller's other chats on this canvas (facts only), how the
 * selection changed since this chat's last turn, the models the user can pick, and builds from the caller's other
 * chats (read only). Everything here is the caller's own: AgentStore is scoped to the workspace and the user, and the
 * canvas is the run's own. Message text of other chats never goes into the context: only `get_canvas_history`
 * (canvasHistory below) returns it, clipped and marked untrusted.
 */
import { getLibrary, getStore, MakeStore, type AgentStore, type Library, type Store } from "@stash/data";
import { getFrame, listCards, listFrames, listGroups, listItemNodes } from "@stash/doc";
import { CANVAS_WRITE_TOOLS, type ChatMessage, type StoreScope } from "@stash/schema";
import { agentModels } from "./models";
import { withCanvasPeer, openCanvasPeerGrant, runCanvasPeerGrant } from "./canvas-peer";
import { agentStore } from "./state";
import { SITE_MAKE_TOOLS } from "./last-built";

/** The awareness blocks together, measured as sent (JSON with "<" escaped). */
export const AWARENESS_MAX_BYTES = 2500;
const NAME_MAX = 60;
const CANVAS_FRAMES_MAX = 12;
const CANVAS_SECTIONS_MAX = 8;
const USER_BOARDS_MAX = 8;
const HISTORY_THREADS_MAX = 3;
const RECENT_BUILDS_MAX = 3;
const SINCE_IDS_MAX = 12;

const clipName = (v: unknown) => {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return s.length > NAME_MAX ? `${s.slice(0, NAME_MAX - 1)}…` : s;
};
/** Bytes of a value as buildPrompt sends it. */
export const sentBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v).replace(/</g, "\\u003c"));
const originOf = (conversationId: string) => `agent:chat.${conversationId}`;
/** CANVAS_WRITE_TOOLS is the canvas-scope gate, so it also holds read_site, which changes nothing. */
const WRITE_TOOLS: ReadonlySet<string> = new Set([...CANVAS_WRITE_TOOLS, ...SITE_MAKE_TOOLS].filter((n) => n !== "read_site"));

// ---------------------------------------------------------------- canvas snapshot (one peer read)

export interface CanvasSnap {
  frames: { id: string; name: string; makeType: string; makeId: string | null; createdBy: string | null }[];
  /** Each item node: who placed it (null: a person) and its cached title. */
  items: { by: string | null; title: string }[];
  sections: string[];
  cards: number;
}

export async function readCanvasSnap(canvasId: string, timeoutMs: number, runId?: string): Promise<CanvasSnap | null> {
  try {
    const grant = runId ? runCanvasPeerGrant(runId, canvasId) : openCanvasPeerGrant(canvasId);
    return await withCanvasPeer(
      grant.documentName,
      (doc) => ({
        frames: listFrames(doc).map((f) => {
          const raw = f as unknown as Record<string, unknown>;
          return {
            id: f.id,
            name: typeof f.name === "string" ? f.name : "",
            makeType: typeof f.makeType === "string" ? f.makeType : "",
            makeId: typeof f.makeId === "string" ? f.makeId : null,
            createdBy: typeof raw.createdBy === "string" ? raw.createdBy : null,
          };
        }),
        items: listItemNodes(doc).map((n) => ({ by: typeof n.createdBy === "string" ? n.createdBy : null, title: typeof n.cache?.title === "string" ? n.cache.title : "" })),
        sections: listGroups(doc).map((g) => g.name),
        cards: listCards(doc).length,
      }),
      { timeoutMs, token: grant.token },
    );
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- blocks

export interface LibraryBlock {
  items: number;
  boards: number;
  kinds: Record<string, number>;
  /** Titles of this workspace's boards (what list_boards and the library show the user). */
  boardTitles: string[];
}

/** Library counts per process (the catalogue is read-only); keyed by the library object so a reload counts again. */
const catalogueCounts = new WeakMap<Library, { items: number; boards: number; kinds: Record<string, number> }>();

/** Library plus the workspace's own items and boards, read from the caller's store on every call, never cached. */
export function libraryBlock(store: Store): LibraryBlock {
  const lib = getLibrary();
  let base = catalogueCounts.get(lib);
  if (!base) {
    const kinds: Record<string, number> = {};
    for (const s of lib.summaries()) kinds[s.kind] = (kinds[s.kind] ?? 0) + 1;
    base = { items: lib.summaries().length, boards: lib.boards().length, kinds };
    catalogueCounts.set(lib, base);
  }
  const ownItems = store.listItems();
  const ownBoards = store.listBoards();
  const kinds = { ...base.kinds };
  for (const it of ownItems) kinds[it.kind] = (kinds[it.kind] ?? 0) + 1;
  return {
    items: base.items + ownItems.length,
    boards: base.boards + ownBoards.length,
    kinds,
    boardTitles: ownBoards.slice(0, USER_BOARDS_MAX).map((b) => clipName(b.title)),
  };
}

export interface CanvasBlock {
  title: string;
  counts: { frames: number; items: number; sections: number; cards: number };
  /** Front-most frames. `make` is the frame's make type ("" for a plain frame); `mine`: built by this chat. */
  frames: { id: string; name: string; make: string; mine: boolean }[];
  sections: string[];
}

export function canvasBlock(snap: CanvasSnap, title: string, conversationId: string): CanvasBlock {
  const mine = originOf(conversationId);
  return {
    title: clipName(title),
    counts: { frames: snap.frames.length, items: snap.items.length, sections: snap.sections.length, cards: snap.cards },
    frames: snap.frames.slice(-CANVAS_FRAMES_MAX).reverse().map((f) => ({ id: f.id, name: clipName(f.name), make: f.makeType, mine: f.createdBy === mine })),
    sections: snap.sections.slice(0, CANVAS_SECTIONS_MAX).map(clipName),
  };
}

export interface HistoryThread {
  thread: string;
  date: string;
  turns: number;
  /** Frames on the canvas that chat built: name and make type. */
  built: { name: string; make: string }[];
  /** Items on the canvas that chat placed. */
  placed: number;
  /** Canvas writes that chat made, by tool. */
  writes: Record<string, number>;
}

/** The most chats the store lists at once (AgentStore.listConversations). */
const OTHER_THREADS_ALL = 199;

/** The caller's other chats on this canvas, newest first, as facts: no message text. */
export function otherThreads(store: AgentStore, canvasId: string, conversationId: string, limit: number) {
  return store.listConversations(`canvas:${canvasId}`, limit + 1).filter((c) => c.id !== conversationId).slice(0, limit);
}

function threadFacts(id: string, updatedAt: string, messages: readonly ChatMessage[], snap: CanvasSnap | null): HistoryThread {
  const origin = originOf(id);
  const writes: Record<string, number> = {};
  for (const m of messages) for (const e of m.events) if (e.type === "tool_result" && e.ok && WRITE_TOOLS.has(e.name)) writes[e.name] = (writes[e.name] ?? 0) + 1;
  const built = (snap?.frames ?? []).filter((f) => f.createdBy === origin);
  return {
    thread: id,
    date: updatedAt.slice(0, 10),
    turns: messages.filter((m) => m.role === "user").length,
    built: built.slice(-4).map((f) => ({ name: clipName(f.name), make: f.makeType })),
    placed: (snap?.items ?? []).filter((c) => c.by === origin).length,
    writes,
  };
}

export function historyBlock(store: AgentStore, canvasId: string, conversationId: string, snap: CanvasSnap | null): HistoryThread[] {
  return otherThreads(store, canvasId, conversationId, HISTORY_THREADS_MAX).map((c) => threadFacts(c.id, c.updatedAt, store.listMessages(c.id), snap));
}

export interface SinceBlock {
  added: string[];
  removed: string[];
}

/** How the selection changed since this chat's last turn; null on the first turn. */
export function sinceBlock(history: readonly ChatMessage[], selectedNodeIds: readonly string[]): SinceBlock | null {
  const last = [...history].reverse().find((m) => m.role === "user" && m.context);
  if (!last?.context) return null;
  const before = new Set(last.context.selectedNodeIds ?? []);
  const now = new Set(selectedNodeIds);
  return {
    added: [...now].filter((id) => !before.has(id)).slice(0, SINCE_IDS_MAX),
    removed: [...before].filter((id) => !now.has(id)).slice(0, SINCE_IDS_MAX),
  };
}

export interface AppBlock {
  /** Chat models the user can pick in the composer now. */
  models: string[];
  /** The tool that answers how the app works. */
  guide: "get_app_guide";
}

export function appBlock(): AppBlock {
  return { models: agentModels().filter((m) => m.available).map((m) => m.label), guide: "get_app_guide" };
}

export interface RecentBuild {
  frameId: string;
  name: string;
  kind: string;
  thread: string;
}

/**
 * Up to three makes on this canvas built by the caller's other chats, newest chat first. Read only: they are never
 * lastBuilt and give no edit right. A make counts only while its record names this canvas and frame and the frame
 * still holds it.
 */
export function recentBuilds(scope: StoreScope, threads: readonly { id: string }[], canvasId: string, snap: CanvasSnap | null): RecentBuild[] {
  if (!snap) return [];
  const makes = new MakeStore(getStore(scope));
  const out: RecentBuild[] = [];
  for (const t of threads) {
    const origin = originOf(t.id);
    for (const f of [...snap.frames].reverse()) {
      if (out.length >= RECENT_BUILDS_MAX) return out;
      if (f.createdBy !== origin || !f.makeId) continue;
      const make = makes.get(f.makeId);
      if (!make || make.canvasId !== canvasId || make.frameId !== f.id) continue;
      out.push({ frameId: f.id, name: clipName(f.name), kind: make.makeType, thread: t.id });
    }
  }
  return out;
}

// ---------------------------------------------------------------- the cap

export interface Awareness {
  library?: LibraryBlock;
  canvas?: CanvasBlock;
  history?: { note: string; threads: HistoryThread[] };
  since?: SinceBlock;
  app?: AppBlock;
  recentBuilds?: { note: string; builds: RecentBuild[] };
}

export const HISTORY_NOTE = "Your other chats on this canvas, facts only. get_canvas_history gives their requests.";
export const RECENT_BUILDS_NOTE = "Built in your other chats here. Read only: not this chat's build to change.";

/**
 * Cut the blocks to AWARENESS_MAX_BYTES in a fixed order: older history threads, selection ids, sections, board
 * titles, recent builds, then back frames (the three front-most last); then whole blocks (history, recentBuilds,
 * since, library, canvas, app). Returns a copy.
 */
export function fitAwareness(input: Awareness, max = AWARENESS_MAX_BYTES): Awareness {
  const a: Awareness = structuredClone(input);
  const fits = () => sentBytes(a) <= max;
  const trims: (() => boolean)[] = [
    () => !!a.history?.threads.length && (a.history.threads.pop(), true),
    () => !!a.since?.added.length && (a.since.added.pop(), true),
    () => !!a.since?.removed.length && (a.since.removed.pop(), true),
    () => !!a.canvas?.sections.length && (a.canvas.sections.pop(), true),
    () => !!a.library?.boardTitles.length && (a.library.boardTitles.pop(), true),
    () => !!a.recentBuilds?.builds.length && (a.recentBuilds.builds.pop(), true),
    // Frames last, down to the three front-most; then the rest of them.
    () => (a.canvas?.frames.length ?? 0) > 3 && (a.canvas!.frames.pop(), true),
    () => !!a.canvas?.frames.length && (a.canvas.frames.pop(), true),
  ];
  for (const trim of trims) while (!fits() && trim());
  for (const key of ["history", "recentBuilds", "since", "library", "canvas", "app"] as const) {
    if (fits()) break;
    delete a[key];
  }
  if (a.history && a.history.threads.length === 0) delete a.history;
  if (a.recentBuilds && a.recentBuilds.builds.length === 0) delete a.recentBuilds;
  return a;
}

/** Every block for one canvas turn (library turns get library and app only). */
export function buildAwareness(o: {
  scope: StoreScope;
  canvasId: string | null;
  conversationId: string;
  history: readonly ChatMessage[];
  selectedNodeIds: readonly string[];
  snap: CanvasSnap | null;
}): Awareness {
  const store = getStore(o.scope);
  const a: Awareness = { library: libraryBlock(store), app: appBlock() };
  if (!o.canvasId) return fitAwareness(a);
  const agents = agentStore(o.scope);
  let title = "";
  try {
    title = String((store.listCanvases() as { id: string; title: string }[]).find((c) => c.id === o.canvasId)?.title ?? "");
  } catch {
    // An unregistered canvas has no title.
  }
  if (o.snap) a.canvas = canvasBlock(o.snap, title, o.conversationId);
  const threads = historyBlock(agents, o.canvasId, o.conversationId, o.snap);
  if (threads.length) a.history = { note: HISTORY_NOTE, threads };
  const since = sinceBlock(o.history, o.selectedNodeIds);
  if (since) a.since = since;
  // Every other chat here (the store's cap), not only the newest few: chats that built nothing must not hide a build.
  const builds = recentBuilds(o.scope, otherThreads(agents, o.canvasId, o.conversationId, OTHER_THREADS_ALL), o.canvasId, o.snap);
  if (builds.length) a.recentBuilds = { note: RECENT_BUILDS_NOTE, builds };
  return fitAwareness(a);
}

// ---------------------------------------------------------------- get_canvas_history

export const HISTORY_REQUEST_MAX = 200;
const HISTORY_TOOL_THREADS = 5;
const HISTORY_TOOL_REQUESTS = 6;

export interface CanvasHistory {
  threads: (HistoryThread & { title: string; requests: string[]; placedItems: string[] })[];
}

/**
 * The caller's other chats on the run's canvas: their requests (clipped, newest last) and what each built. The
 * current chat is left out; `threadId` keeps one chat (an unknown or foreign id gives none). The caller marks the
 * result untrusted: it is data, and it gives no permission, selection or reference.
 */
const PLACED_TITLES_MAX = 12;

export function canvasHistory(scope: StoreScope, canvasId: string, conversationId: string, snap: CanvasSnap | null, threadId?: string): CanvasHistory {
  const agents = agentStore(scope);
  // One chat by id: the caller's own (the store reads only this user's), on this canvas, not the current one; found
  // however many newer chats there are.
  const one = threadId ? agents.getConversation(threadId) : null;
  const threads = threadId
    ? one && one.scope === `canvas:${canvasId}` && one.id !== conversationId ? [one] : []
    : otherThreads(agents, canvasId, conversationId, HISTORY_TOOL_THREADS);
  return {
    threads: threads.map((c) => {
      const messages = agents.listMessages(c.id);
      const requests = messages
        .filter((m) => m.role === "user")
        .slice(-HISTORY_TOOL_REQUESTS)
        .map((m) => (m.text.length > HISTORY_REQUEST_MAX ? `${m.text.slice(0, HISTORY_REQUEST_MAX - 1)}…` : m.text));
      const origin = originOf(c.id);
      // Tool output only (never the context block): the titles of what that chat placed that are still on the canvas.
      const placedItems = (snap?.items ?? []).filter((i) => i.by === origin).slice(-PLACED_TITLES_MAX).map((i) => clipName(i.title));
      return { ...threadFacts(c.id, c.updatedAt, messages, snap), title: clipName(c.title), requests, placedItems };
    }),
  };
}

/** Make ids of every site this chat built in an earlier turn (newest first). */
export function siteMakesOf(messages: readonly ChatMessage[]): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const e of [...messages[i]!.events].reverse()) {
      if (e.type !== "tool_result" || !e.ok || !SITE_MAKE_TOOLS.has(e.name)) continue;
      const m = /, make ([A-Za-z0-9_-]{1,100})$/.exec(e.summary);
      if (m && !out.includes(m[1]!)) out.push(m[1]!);
    }
  }
  return out;
}

/**
 * Built sites view_frame may render this run (Spec 1D): a selected site frame, or a site this chat built in an earlier
 * turn. Each grant is bound to the make and its rev at run start; viewFrames checks the binding again and refuses a
 * site that changed since. Never a write grant.
 */
export function siteReadGrants(
  scope: StoreScope,
  canvasId: string,
  snap: CanvasSnap | null,
  history: readonly ChatMessage[],
  selectedNodeIds: readonly string[],
): Map<string, { makeId: string; rev: number }> {
  const out = new Map<string, { makeId: string; rev: number }>();
  if (!snap) return out;
  const makes = new MakeStore(getStore(scope));
  const selected = new Set(selectedNodeIds);
  const frames = new Map(snap.frames.map((f) => [f.id, f]));
  const want: { frameId: string; makeId: string }[] = [];
  for (const f of snap.frames) if (selected.has(f.id) && f.makeType === "site" && f.makeId) want.push({ frameId: f.id, makeId: f.makeId });
  for (const makeId of siteMakesOf(history)) {
    const frameId = makes.get(makeId)?.frameId;
    if (frameId) want.push({ frameId, makeId });
  }
  for (const { frameId, makeId } of want) {
    if (out.has(frameId)) continue;
    const frame = frames.get(frameId);
    const make = makes.get(makeId);
    if (!frame || frame.makeType !== "site" || frame.makeId !== makeId) continue;
    if (!make || make.canvasId !== canvasId || make.frameId !== frameId || make.makeType !== "site") continue;
    out.set(frameId, { makeId, rev: make.rev });
  }
  return out;
}
