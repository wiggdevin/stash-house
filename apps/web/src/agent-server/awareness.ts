import { getLibrary, getStore, MakeStore, type AgentStore, type Library, type Store } from "@stash/data";
import { listCards, listFrames, listGroups, listItemNodes } from "@stash/doc";
import { CANVAS_WRITE_TOOLS, type ChatMessage, type StoreScope } from "@stash/schema";
import { openCanvasPeerGrant, runCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { MAKE_MARK, SITE_MAKE_TOOLS } from "./last-built";
import { agentModels } from "./models";
import { agentStore } from "./state";

export const AWARENESS_MAX_BYTES = 2500;
export const HISTORY_REQUEST_MAX = 200;
export const HISTORY_NOTE = "Your other chats on this canvas, facts only. get_canvas_history gives their requests.";
export const RECENT_BUILDS_NOTE = "Built in your other chats here. Read only: not this chat's build to change.";

const NAME_MAX = 60, CANVAS_FRAMES_MAX = 12, CANVAS_SECTIONS_MAX = 8, USER_BOARDS_MAX = 8;
const HISTORY_THREADS_MAX = 3, RECENT_BUILDS_MAX = 3, SINCE_IDS_MAX = 12, OTHER_THREADS_ALL = 199;
const HISTORY_TOOL_THREADS = 5, HISTORY_TOOL_REQUESTS = 6, PLACED_TITLES_MAX = 12;

const clipName = (v: unknown) => {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  return s.length > NAME_MAX ? `${s.slice(0, NAME_MAX - 1)}…` : s;
};
export const sentBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v).replace(/</g, "\\u003c"));
const originOf = (conversationId: string) => `agent:chat.${conversationId}`;
const WRITE_TOOLS: ReadonlySet<string> = new Set([...CANVAS_WRITE_TOOLS, ...SITE_MAKE_TOOLS].filter((n) => n !== "read_site"));

export interface CanvasSnap {
  frames: { id: string; name: string; makeType: string; makeId: string | null; createdBy: string | null }[];
  items: { by: string | null; title: string }[];
  sections: string[];
  cards: number;
}
export interface LibraryBlock { items: number; boards: number; kinds: Record<string, number>; boardTitles: string[]; }
export interface CanvasBlock {
  title: string;
  counts: { frames: number; items: number; sections: number; cards: number };
  frames: { id: string; name: string; make: string; mine: boolean }[];
  sections: string[];
}
export interface HistoryThread {
  thread: string; date: string; turns: number;
  built: { name: string; make: string }[];
  placed: number;
  writes: Record<string, number>;
}
export interface SinceBlock { added: string[]; removed: string[]; }
export interface AppBlock { models: string[]; guide: "get_app_guide"; }
export interface RecentBuild { frameId: string; name: string; kind: string; thread: string; }
export interface Awareness {
  library?: LibraryBlock;
  canvas?: CanvasBlock;
  history?: { note: string; threads: HistoryThread[] };
  since?: SinceBlock;
  app?: AppBlock;
  recentBuilds?: { note: string; builds: RecentBuild[] };
}
export interface CanvasHistory {
  threads: (HistoryThread & { title: string; requests: string[]; placedItems: string[] })[];
}

export async function readCanvasSnap(canvasId: string, timeoutMs: number, runId?: string): Promise<CanvasSnap | null> {
  try {
    const grant = runId ? runCanvasPeerGrant(runId, canvasId) : openCanvasPeerGrant(canvasId);
    return await withCanvasPeer(grant.documentName, (doc) => ({
      frames: listFrames(doc).map((f) => {
        const raw = f as unknown as Record<string, unknown>;
        return {
          id: f.id, name: typeof f.name === "string" ? f.name : "",
          makeType: typeof f.makeType === "string" ? f.makeType : "",
          makeId: typeof f.makeId === "string" ? f.makeId : null,
          createdBy: typeof raw.createdBy === "string" ? raw.createdBy : null,
        };
      }),
      items: listItemNodes(doc).map((n) => ({ by: typeof n.createdBy === "string" ? n.createdBy : null, title: typeof n.cache?.title === "string" ? n.cache.title : "" })),
      sections: listGroups(doc).map((g) => g.name),
      cards: listCards(doc).length,
    }), { timeoutMs, token: grant.token });
  } catch { return null; }
}

const catalogueCounts = new WeakMap<Library, { items: number; boards: number; kinds: Record<string, number> }>();

export function libraryBlock(store: Store): LibraryBlock {
  const lib = getLibrary();
  let base = catalogueCounts.get(lib);
  if (!base) {
    const kinds: Record<string, number> = {};
    for (const s of lib.summaries()) kinds[s.kind] = (kinds[s.kind] ?? 0) + 1;
    catalogueCounts.set(lib, (base = { items: lib.summaries().length, boards: lib.boards().length, kinds }));
  }
  const ownItems = store.listItems(), ownBoards = store.listBoards();
  const kinds = { ...base.kinds };
  for (const it of ownItems) kinds[it.kind] = (kinds[it.kind] ?? 0) + 1;
  return { items: base.items + ownItems.length, boards: base.boards + ownBoards.length, kinds, boardTitles: ownBoards.slice(0, USER_BOARDS_MAX).map((b) => clipName(b.title)) };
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

export const otherThreads = (store: AgentStore, canvasId: string, conversationId: string, limit: number) =>
  store.listConversations(`canvas:${canvasId}`, limit + 1).filter((c) => c.id !== conversationId).slice(0, limit);

function threadFacts(id: string, updatedAt: string, messages: readonly ChatMessage[], snap: CanvasSnap | null): HistoryThread {
  const origin = originOf(id), writes: Record<string, number> = {};
  for (const m of messages) for (const e of m.events) if (e.type === "tool_result" && e.ok && WRITE_TOOLS.has(e.name)) writes[e.name] = (writes[e.name] ?? 0) + 1;
  return {
    thread: id, date: updatedAt.slice(0, 10),
    turns: messages.filter((m) => m.role === "user").length,
    built: (snap?.frames ?? []).filter((f) => f.createdBy === origin).slice(-4).map((f) => ({ name: clipName(f.name), make: f.makeType })),
    placed: (snap?.items ?? []).filter((c) => c.by === origin).length,
    writes,
  };
}

export const historyBlock = (store: AgentStore, canvasId: string, conversationId: string, snap: CanvasSnap | null): HistoryThread[] =>
  otherThreads(store, canvasId, conversationId, HISTORY_THREADS_MAX).map((c) => threadFacts(c.id, c.updatedAt, store.listMessages(c.id), snap));

export function sinceBlock(history: readonly ChatMessage[], selectedNodeIds: readonly string[]): SinceBlock | null {
  const last = [...history].reverse().find((m) => m.role === "user" && m.context);
  if (!last?.context) return null;
  const before = new Set(last.context.selectedNodeIds ?? []), now = new Set(selectedNodeIds);
  return {
    added: [...now].filter((id) => !before.has(id)).slice(0, SINCE_IDS_MAX),
    removed: [...before].filter((id) => !now.has(id)).slice(0, SINCE_IDS_MAX),
  };
}

export const appBlock = (): AppBlock => ({ models: agentModels().filter((m) => m.available).map((m) => m.label), guide: "get_app_guide" });

export function recentBuilds(scope: StoreScope, threads: readonly { id: string }[], canvasId: string, snap: CanvasSnap | null): RecentBuild[] {
  if (!snap) return [];
  const makes = new MakeStore(getStore(scope)), out: RecentBuild[] = [];
  for (const t of threads) {
    const origin = originOf(t.id);
    for (const f of [...snap.frames].reverse()) {
      if (out.length >= RECENT_BUILDS_MAX) return out;
      if (f.createdBy !== origin || !f.makeId) continue;
      const make = makes.get(f.makeId);
      if (make && make.canvasId === canvasId && make.frameId === f.id) out.push({ frameId: f.id, name: clipName(f.name), kind: make.makeType, thread: t.id });
    }
  }
  return out;
}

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

export function buildAwareness(o: { scope: StoreScope; canvasId: string | null; conversationId: string; history: readonly ChatMessage[]; selectedNodeIds: readonly string[]; snap: CanvasSnap | null }): Awareness {
  const store = getStore(o.scope);
  const a: Awareness = { library: libraryBlock(store), app: appBlock() };
  if (!o.canvasId) return fitAwareness(a);
  const agents = agentStore(o.scope);
  let title = "";
  try { title = String((store.listCanvases() as { id: string; title: string }[]).find((c) => c.id === o.canvasId)?.title ?? ""); } catch { /* unregistered canvas */ }
  if (o.snap) a.canvas = canvasBlock(o.snap, title, o.conversationId);
  const threads = historyBlock(agents, o.canvasId, o.conversationId, o.snap);
  if (threads.length) a.history = { note: HISTORY_NOTE, threads };
  const since = sinceBlock(o.history, o.selectedNodeIds);
  if (since) a.since = since;
  const builds = recentBuilds(o.scope, otherThreads(agents, o.canvasId, o.conversationId, OTHER_THREADS_ALL), o.canvasId, o.snap);
  if (builds.length) a.recentBuilds = { note: RECENT_BUILDS_NOTE, builds };
  return fitAwareness(a);
}

export function canvasHistory(scope: StoreScope, canvasId: string, conversationId: string, snap: CanvasSnap | null, threadId?: string): CanvasHistory {
  const agents = agentStore(scope);
  const one = threadId ? agents.getConversation(threadId) : null;
  const threads = threadId
    ? one && one.scope === `canvas:${canvasId}` && one.id !== conversationId ? [one] : []
    : otherThreads(agents, canvasId, conversationId, HISTORY_TOOL_THREADS);
  return {
    threads: threads.map((c) => {
      const messages = agents.listMessages(c.id);
      const requests = messages.filter((m) => m.role === "user").slice(-HISTORY_TOOL_REQUESTS).map((m) => (m.text.length > HISTORY_REQUEST_MAX ? `${m.text.slice(0, HISTORY_REQUEST_MAX - 1)}…` : m.text));
      const placedItems = (snap?.items ?? []).filter((i) => i.by === originOf(c.id)).slice(-PLACED_TITLES_MAX).map((i) => clipName(i.title));
      return { ...threadFacts(c.id, c.updatedAt, messages, snap), title: clipName(c.title), requests, placedItems };
    }),
  };
}

export function siteMakesOf(messages: readonly ChatMessage[]): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    for (const e of [...messages[i]!.events].reverse()) {
      if (e.type !== "tool_result" || !e.ok || !SITE_MAKE_TOOLS.has(e.name)) continue;
      const m = MAKE_MARK.exec(e.summary);
      if (m && !out.includes(m[1]!)) out.push(m[1]!);
    }
  }
  return out;
}

export function siteReadGrants(scope: StoreScope, canvasId: string, snap: CanvasSnap | null, history: readonly ChatMessage[], selectedNodeIds: readonly string[]): Map<string, { makeId: string; rev: number }> {
  const out = new Map<string, { makeId: string; rev: number }>();
  if (!snap) return out;
  const makes = new MakeStore(getStore(scope)), selected = new Set(selectedNodeIds);
  const frames = new Map(snap.frames.map((f) => [f.id, f]));
  const want: { frameId: string; makeId: string }[] = [];
  for (const f of snap.frames) if (selected.has(f.id) && f.makeType === "site" && f.makeId) want.push({ frameId: f.id, makeId: f.makeId });
  for (const makeId of siteMakesOf(history)) { const frameId = makes.get(makeId)?.frameId; if (frameId) want.push({ frameId, makeId }); }
  for (const { frameId, makeId } of want) {
    if (out.has(frameId)) continue;
    const frame = frames.get(frameId), make = makes.get(makeId);
    if (frame?.makeType === "site" && frame.makeId === makeId && make?.canvasId === canvasId && make.frameId === frameId && make.makeType === "site") {
      out.set(frameId, { makeId, rev: make.rev });
    }
  }
  return out;
}
