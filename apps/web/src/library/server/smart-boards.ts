import { getLibrary, readSmartBoard, readSmartBoards, readSmartPicks, setSmartVector, smartInputsStamp, type SmartBoardRecord, type Store } from "@stash/data";
import { SmartRuleSchema, type ItemSummary, type SmartRule } from "@stash/schema";
import { embedModel } from "@/insights-server/env";
import { canonical, fold, haystack, passes, resolveFilter, type FilterContext } from "./filters";
import { queryVector, rankNearColor, semanticMatches } from "./insight-search";
import { insightRows, type InsightView } from "./insights";

/**
 * Smart boards on read (F8). A smart board's contents are its rule evaluated over the whole catalogue (own items and
 * the library, as read projections), with the owner's pins first (in the order pinned) and excludes taken out. A save
 * that sits on a smart board (an older release or an undo may put one there) counts as a pin after the explicit ones,
 * in save order; its row (part included) is kept, and an exclude hides it. Results are memoised per store and board
 * on everything they depend on: items, rules, picks, saves on smart boards, boards, insights and the library build.
 */
export interface SmartState { rule: SmartRule | null; pins: string[]; excludes: string[]; semantic: "none" | "ready" | "pending" }
export interface SmartDeps {
  view: InsightView;
  /** Every catalogue row, enriched, own newest first then the library (catalog.ts allRows). */
  allRows: () => ItemSummary[];
  find: (id: string) => ItemSummary | null;
  ctx: () => FilterContext;
}

export function parseRule(json: string): SmartRule | null {
  try { const r = SmartRuleSchema.safeParse(JSON.parse(json)); return r.success ? r.data : null; } catch { return null; }
}
const vectorReady = (rec: SmartBoardRecord) => rec.vector !== null && rec.vectorKey === embedModel();
export function smartState(rec: SmartBoardRecord, store: Store): SmartState {
  const rule = parseRule(rec.ruleJson), picks = readSmartPicks(store, rec.boardId);
  return {
    rule, pins: picks.filter((p) => p.mode === "pin").map((p) => p.itemId), excludes: picks.filter((p) => p.mode === "exclude").map((p) => p.itemId),
    semantic: !rule?.semantic ? "none" : vectorReady(rec) ? "ready" : "pending",
  };
}

const memo = new WeakMap<Store, Map<string, { stamp: string; rows: ItemSummary[]; pending: boolean }>>();
const stampOf = (store: Store, view: InsightView) => `${smartInputsStamp(store)}|${view.ownStamp}|${view.libraryStamp}|${getLibrary().generated}|${embedModel()}`;

/** A smart board's contents, or null when `boardId` is not a smart board. */
export function smartContents(store: Store, boardId: string, deps: SmartDeps): ItemSummary[] | null {
  const rec = readSmartBoard(store, boardId);
  if (!rec) return null;
  const stamp = stampOf(store, deps.view), boards = memo.get(store) ?? (memo.set(store, new Map()), memo.get(store)!), hit = boards.get(boardId);
  if (hit?.stamp === stamp) { if (hit.pending) wantSmartVector(store, boardId, rec.ruleJson); return hit.rows; }
  const rows = evaluate(store, rec, deps), pending = smartState(rec, store).semantic === "pending";
  boards.set(boardId, { stamp, rows, pending });
  if (pending) wantSmartVector(store, boardId, rec.ruleJson);
  return rows;
}

function evaluate(store: Store, rec: SmartBoardRecord, deps: SmartDeps): ItemSummary[] {
  const state = smartState(rec, store), rule = state.rule, excluded = new Set(state.excludes);
  let matched: ItemSummary[] = [];
  if (rule) {
    const f = resolveFilter({ q: rule.q, kinds: rule.kinds?.join(","), type: rule.type, sources: rule.sources?.join(",") }, null), ctx = deps.ctx();
    const tags = (rule.tags ?? []).map(fold), added = rule.date ? addedDates(store) : null;
    matched = deps.allRows().filter((s) => {
      if (!passes(s, f, ctx)) return false;
      if (tags.length) { const own = new Set(canonical(s).tags.map(fold)); if (!tags.every((t) => own.has(t))) return false; }
      if (added) { const d = added.get(s.id)?.slice(0, 10); if (!d || (rule.date!.from && d < rule.date!.from) || (rule.date!.to && d > rule.date!.to)) return false; }
      return true;
    });
    if (rule.semantic) matched = semanticPart(store, rec, rule.semantic, matched, deps.view);
    if (rule.nearColor) matched = rankNearColor(matched, rule.nearColor, deps.view);
  }
  const out: ItemSummary[] = [], seen = new Set<string>();
  for (const id of [...state.pins, ...store.listSaves(rec.boardId).map((x) => x.itemId)]) {
    if (excluded.has(id) || seen.has(id)) continue;
    const s = deps.find(id);
    if (s) { out.push(s); seen.add(id); }
  }
  for (const s of matched) if (!excluded.has(s.id) && !seen.has(s.id)) { out.push(s); seen.add(s.id); }
  return out;
}

/** Own items' added dates (library items have none). */
function addedDates(store: Store): Map<string, string> {
  return new Map(store.listItems().flatMap((i) => (i.createdAt ? [[i.id, i.createdAt] as [string, string]] : [])));
}

/**
 * The semantic criterion: items whose meaning matches the rule's text above the same relative cutoff semantic search
 * uses (over the same whole-catalogue baseline), plus items that hold its words; closest first. Until the text has a
 * stored vector, only the word matches count.
 */
function semanticPart(store: Store, rec: SmartBoardRecord, text: string, rows: ItemSummary[], view: InsightView): ItemSummary[] {
  const words = fold(text).split(/\s+/).filter(Boolean), lexical = rows.filter((s) => { const hay = haystack(s); return words.every((w) => hay.includes(w)); });
  if (!vectorReady(rec)) return lexical;
  const pool: { id: string; embedding: Float32Array }[] = [], byId = new Map<string, ItemSummary>();
  for (const s of rows) { const e = view.of(s)?.row.embedding; if (e) { pool.push({ id: s.id, embedding: e }); byId.set(s.id, s); } }
  const all = insightRows(store), baseline: { id: string; embedding: Float32Array }[] = [];
  for (const part of [all.own, all.library]) for (const [id, r] of part) if (r.embedding) baseline.push({ id, embedding: r.embedding });
  const found = semanticMatches(rec.vector!, pool, baseline).map((m) => byId.get(m.id)!), ids = new Set(found.map((s) => s.id));
  return [...found, ...lexical.filter((s) => !ids.has(s.id))];
}

const inflight = new Map<string, Promise<boolean>>();
/**
 * Embeds a smart board's semantic text with the local model and stores the vector beside its rule. Deduplicated per
 * board and rule; false when there is nothing to do. Throws ModelUnavailableError when the model is down.
 */
export function refreshSmartVector(store: Store, boardId: string): Promise<boolean> {
  const rec = readSmartBoard(store, boardId), rule = rec ? parseRule(rec.ruleJson) : null;
  if (!rec || !rule?.semantic || vectorReady(rec)) return Promise.resolve(false);
  const key = `${store.scope.workspaceId}\n${boardId}\n${rec.ruleJson}`, running = inflight.get(key);
  if (running) return running;
  const job = queryVector(rule.semantic).then((v) => setSmartVector(store, boardId, rec.ruleJson, v, embedModel())).finally(() => inflight.delete(key));
  inflight.set(key, job);
  return job;
}

/**
 * Semantic rules still waiting for their vector, embedded off the read path: a listing only notes the board here (no
 * request starts inside it), and a timer works the queue one board at a time. A failure (the model down) waits
 * SMART_RETRY_BASE_MS, doubling to SMART_RETRY_MAX_MS, then tries again; an edited rule starts over at once.
 */
export const SMART_RETRY_BASE_MS = 5_000, SMART_RETRY_MAX_MS = 10 * 60_000;
interface Wanted { store: Store; boardId: string; ruleJson: string; attempts: number; at: number }
// On globalThis, like the worker and model holders: one queue per process however often this module is loaded.
const queue = ((globalThis as { [k: symbol]: unknown })[Symbol.for("stash.smart.vector-queue")] ??= { wanted: new Map(), timer: null, draining: false }) as
  { wanted: Map<string, Wanted>; timer: ReturnType<typeof setTimeout> | null; draining: boolean };
const wanted = queue.wanted;
export function wantSmartVector(store: Store, boardId: string, ruleJson: string): void {
  const key = `${store.scope.workspaceId}\n${boardId}`, had = wanted.get(key);
  if (had && had.ruleJson === ruleJson && had.store === store) return;
  wanted.set(key, { store, boardId, ruleJson, attempts: 0, at: Date.now() });
  scheduleDrain();
}
function scheduleDrain(): void {
  if (queue.draining || !wanted.size) return;
  if (queue.timer) clearTimeout(queue.timer);
  const next = Math.min(...[...wanted.values()].map((w) => w.at));
  queue.timer = setTimeout(() => { queue.timer = null; void drain(); }, Math.max(0, next - Date.now()));
  queue.timer.unref?.();
}
async function drain(): Promise<void> {
  queue.draining = true;
  try {
    for (const [key, w] of [...wanted]) {
      if (w.at > Date.now()) continue;
      try {
        await refreshSmartVector(w.store, w.boardId);
        if (wanted.get(key) === w) wanted.delete(key); // done, or nothing left to do (deleted board, rule without text)
      } catch {
        w.attempts++;
        w.at = Date.now() + Math.min(SMART_RETRY_MAX_MS, SMART_RETRY_BASE_MS * 2 ** Math.min(10, w.attempts - 1));
      }
    }
  } finally {
    queue.draining = false;
    scheduleDrain();
  }
}
/** For tests: the boards waiting for a vector, with their attempts. */
export const smartVectorQueue = () => [...wanted.values()].map((w) => ({ boardId: w.boardId, attempts: w.attempts, at: w.at }));

/** Every smart board's contents by board id (for board facets, boardIds filters and "on boards"). */
export function allSmartContents(store: Store, deps: SmartDeps): Map<string, ItemSummary[]> {
  const out = new Map<string, ItemSummary[]>();
  for (const id of readSmartBoards(store).keys()) { const rows = smartContents(store, id, deps); if (rows) out.set(id, rows); }
  return out;
}
