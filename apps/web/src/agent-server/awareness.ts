import { getLibrary, getStore, MakeStore, type AgentStore, type Library, type Store } from "@stash/data";
import { listCards, listFrames, listGroups, listItemNodes } from "@stash/doc";
import { CANVAS_WRITE_TOOLS, type ChatMessage, type StoreScope } from "@stash/schema";
import { openCanvasPeerGrant, runCanvasPeerGrant, withCanvasPeer } from "./canvas-peer";
import { MAKE_MARK, SITE_MAKE_TOOLS } from "@/lib/make-mark";
import { agentModels } from "./models";
import { agentStore } from "./state";

export const AWARENESS_MAX_BYTES = 2500, HISTORY_REQUEST_MAX = 200;
const HISTORY_NOTE = "Your other chats on this canvas, facts only. get_canvas_history gives their requests.";
const RECENT_BUILDS_NOTE = "Built in your other chats here. Read only: not this chat's build to change.";
const NAME_MAX = 60, WRITE_TOOLS: ReadonlySet<string> = new Set([...CANVAS_WRITE_TOOLS, ...SITE_MAKE_TOOLS].filter((n) => n !== "read_site"));
const clipName = (v: unknown) => { const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : ""; return s.length > NAME_MAX ? `${s.slice(0, NAME_MAX - 1)}…` : s; };
export const sentBytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v).replace(/</g, "\\u003c"));
const originOf = (conversationId: string) => `agent:chat.${conversationId}`;

export interface CanvasSnap { frames: { id: string; name: string; makeType: string; makeId: string | null; createdBy: string | null; device?: string }[]; items: { by: string | null; title: string }[]; sections: string[]; cards: number; }
interface LibraryBlock { items: number; boards: number; kinds: Record<string, number>; boardTitles: string[]; }
interface HistoryThread { thread: string; date: string; turns: number; built: { name: string; make: string }[]; placed: number; writes: Record<string, number>; }
interface SinceBlock { added: string[]; removed: string[]; }
export interface Awareness {
  library?: LibraryBlock;
  canvas?: { title: string; counts: { frames: number; items: number; sections: number; cards: number }; frames: { id: string; name: string; make: string; mine: boolean }[]; sections: string[] };
  history?: { note: string; threads: HistoryThread[] };
  since?: SinceBlock; app?: { models: string[]; guide: "get_app_guide" };
  recentBuilds?: { note: string; builds: { frameId: string; name: string; kind: string; thread: string }[] };
}
export interface CanvasHistory { threads: (HistoryThread & { title: string; requests: string[]; placedItems: string[] })[]; }

export async function readCanvasSnap(canvasId: string, timeoutMs: number, runId?: string): Promise<CanvasSnap | null> {
  try {
    const grant = runId ? runCanvasPeerGrant(runId, canvasId) : openCanvasPeerGrant(canvasId);
    return await withCanvasPeer(grant.documentName, (doc) => ({
      frames: listFrames(doc).map((f) => { const raw = f as unknown as Record<string, unknown>; return { id: f.id, name: typeof f.name === "string" ? f.name : "", makeType: typeof f.makeType === "string" ? f.makeType : "", makeId: typeof f.makeId === "string" ? f.makeId : null, createdBy: typeof raw.createdBy === "string" ? raw.createdBy : null, ...(typeof f.device === "string" ? { device: f.device } : {}) }; }),
      items: listItemNodes(doc).map((n) => ({ by: typeof n.createdBy === "string" ? n.createdBy : null, title: typeof n.cache?.title === "string" ? n.cache.title : "" })),
      sections: listGroups(doc).map((g) => g.name), cards: listCards(doc).length,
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
  const ownItems = store.listItems(), ownBoards = store.listBoards(), kinds = { ...base.kinds };
  for (const it of ownItems) kinds[it.kind] = (kinds[it.kind] ?? 0) + 1;
  return { items: base.items + ownItems.length, boards: base.boards + ownBoards.length, kinds, boardTitles: ownBoards.slice(0, 8).map((b) => clipName(b.title)) };
}

const otherThreads = (store: AgentStore, canvasId: string, conversationId: string, limit: number) =>
  store.listConversations(`canvas:${canvasId}`, limit + 1).filter((c) => c.id !== conversationId).slice(0, limit);

function threadFacts(id: string, updatedAt: string, messages: readonly ChatMessage[], snap: CanvasSnap | null): HistoryThread {
  const origin = originOf(id), writes: Record<string, number> = {};
  for (const m of messages) for (const e of m.events) if (e.type === "tool_result" && e.ok && WRITE_TOOLS.has(e.name)) writes[e.name] = (writes[e.name] ?? 0) + 1;
  return { thread: id, date: updatedAt.slice(0, 10), turns: messages.filter((m) => m.role === "user").length, built: (snap?.frames ?? []).filter((f) => f.createdBy === origin).slice(-4).map((f) => ({ name: clipName(f.name), make: f.makeType })), placed: (snap?.items ?? []).filter((c) => c.by === origin).length, writes };
}

export function sinceBlock(history: readonly ChatMessage[], selectedNodeIds: readonly string[]): SinceBlock | null {
  const last = [...history].reverse().find((m) => m.role === "user" && m.context);
  if (!last?.context) return null;
  const before = new Set(last.context.selectedNodeIds ?? []), now = new Set(selectedNodeIds);
  return { added: [...now].filter((id) => !before.has(id)).slice(0, 12), removed: [...before].filter((id) => !now.has(id)).slice(0, 12) };
}

export function fitAwareness(input: Awareness, max = AWARENESS_MAX_BYTES): Awareness {
  const a: Awareness = structuredClone(input), fits = () => sentBytes(a) <= max;
  const pop = (arr: unknown[] | undefined, min = 0) => !!arr && arr.length > min && (arr.pop(), true);
  for (const trim of [() => pop(a.history?.threads), () => pop(a.since?.added), () => pop(a.since?.removed), () => pop(a.canvas?.sections), () => pop(a.library?.boardTitles), () => pop(a.recentBuilds?.builds), () => pop(a.canvas?.frames, 3), () => pop(a.canvas?.frames)]) while (!fits() && trim());
  for (const key of ["history", "recentBuilds", "since", "library", "canvas", "app"] as const) { if (fits()) break; delete a[key]; }
  if (a.history && !a.history.threads.length) delete a.history;
  if (a.recentBuilds && !a.recentBuilds.builds.length) delete a.recentBuilds;
  return a;
}

export function buildAwareness(o: { scope: StoreScope; canvasId: string | null; conversationId: string; history: readonly ChatMessage[]; selectedNodeIds: readonly string[]; snap: CanvasSnap | null }): Awareness {
  const store = getStore(o.scope), a: Awareness = { library: libraryBlock(store), app: { models: agentModels().filter((m) => m.available).map((m) => m.label), guide: "get_app_guide" } };
  if (!o.canvasId) return fitAwareness(a);
  const agents = agentStore(o.scope);
  let title = "";
  try { title = String((store.listCanvases() as { id: string; title: string }[]).find((c) => c.id === o.canvasId)?.title ?? ""); } catch {}
  if (o.snap) {
    const mine = originOf(o.conversationId);
    a.canvas = {
      title: clipName(title), counts: { frames: o.snap.frames.length, items: o.snap.items.length, sections: o.snap.sections.length, cards: o.snap.cards },
      frames: o.snap.frames.slice(-12).reverse().map((f) => ({ id: f.id, name: clipName(f.name), make: f.makeType, mine: f.createdBy === mine })),
      sections: o.snap.sections.slice(0, 8).map(clipName),
    };
  }
  const threads = otherThreads(agents, o.canvasId, o.conversationId, 3).map((c) => threadFacts(c.id, c.updatedAt, agents.listMessages(c.id), o.snap));
  if (threads.length) a.history = { note: HISTORY_NOTE, threads };
  const since = sinceBlock(o.history, o.selectedNodeIds);
  if (since) a.since = since;
  if (o.snap) {
    const makes = new MakeStore(store), builds: { frameId: string; name: string; kind: string; thread: string }[] = [];
    for (const t of otherThreads(agents, o.canvasId, o.conversationId, 199)) {
      const origin = originOf(t.id);
      for (const f of [...o.snap.frames].reverse()) {
        if (builds.length >= 3) break;
        const make = f.createdBy === origin && f.makeId ? makes.get(f.makeId) : null;
        if (make && make.canvasId === o.canvasId && make.frameId === f.id) builds.push({ frameId: f.id, name: clipName(f.name), kind: make.makeType, thread: t.id });
      }
      if (builds.length >= 3) break;
    }
    if (builds.length) a.recentBuilds = { note: RECENT_BUILDS_NOTE, builds };
  }
  return fitAwareness(a);
}

export function canvasHistory(scope: StoreScope, canvasId: string, conversationId: string, snap: CanvasSnap | null, threadId?: string): CanvasHistory {
  const agents = agentStore(scope), one = threadId ? agents.getConversation(threadId) : null;
  const threads = threadId ? (one && one.scope === `canvas:${canvasId}` && one.id !== conversationId ? [one] : []) : otherThreads(agents, canvasId, conversationId, 5);
  return {
    threads: threads.map((c) => {
      const messages = agents.listMessages(c.id);
      const requests = messages.filter((m) => m.role === "user").slice(-6).map((m) => (m.text.length > HISTORY_REQUEST_MAX ? `${m.text.slice(0, HISTORY_REQUEST_MAX - 1)}…` : m.text));
      const placedItems = (snap?.items ?? []).filter((i) => i.by === originOf(c.id)).slice(-12).map((i) => clipName(i.title));
      return { ...threadFacts(c.id, c.updatedAt, messages, snap), title: clipName(c.title), requests, placedItems };
    }),
  };
}

export function siteReadGrants(scope: StoreScope, canvasId: string, snap: CanvasSnap | null, history: readonly ChatMessage[], selectedNodeIds: readonly string[]): Map<string, { makeId: string; rev: number }> {
  const out = new Map<string, { makeId: string; rev: number }>();
  if (!snap) return out;
  const makes = new MakeStore(getStore(scope)), selected = new Set(selectedNodeIds), frames = new Map(snap.frames.map((f) => [f.id, f]));
  // A selected screen of a phone app stands for the app, whose own frame is an iPhone too.
  const appOwner = (f: { makeId?: string | null; device?: string | null }) => { const id = f.device === "iphone" && f.makeId ? makes.get(f.makeId)?.frameId : null; return id && frames.get(id)?.device === "iphone" ? id : null; };
  const want: { frameId: string; makeId: string }[] = snap.frames.filter((f) => selected.has(f.id) && f.makeType === "site" && f.makeId).map((f) => ({ frameId: appOwner(f) ?? f.id, makeId: f.makeId! }));
  for (let i = history.length - 1; i >= 0; i--)
    for (const e of [...history[i]!.events].reverse()) {
      const m = e.type === "tool_result" && e.ok && SITE_MAKE_TOOLS.has(e.name) ? MAKE_MARK.exec(e.summary) : null;
      const frameId = m ? makes.get(m[1]!)?.frameId : null;
      if (m && frameId) want.push({ frameId, makeId: m[1]! });
    }
  for (const { frameId, makeId } of want) {
    if (out.has(frameId)) continue;
    const frame = frames.get(frameId), make = makes.get(makeId);
    if (frame?.makeType === "site" && frame.makeId === makeId && make?.canvasId === canvasId && make.frameId === frameId && make.makeType === "site") out.set(frameId, { makeId, rev: make.rev });
  }
  return out;
}
