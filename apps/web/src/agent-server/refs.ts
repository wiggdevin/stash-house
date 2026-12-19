/**
 * Conversation reference numbers on the server (agent-refs.ts). One job snapshot per read, from the job store with
 * re-prices followed (jobs.ts jobForApprovalKey), used by the runner (the model's map, pickedRefs) and by GET
 * /api/agent/conversations/:id (the `refs` the chat shows), so the numbers the user sees and the ones the server resolves
 * are computed from the same data.
 */
import {
  CHAT_LIBRARY_ID,
  conversationRefs,
  itemGridIds,
  refApprovalKeys,
  type ChatMessage,
  type ConversationRef,
  type GenJob,
  type StoreScope,
} from "@stash/schema";
import { approvalKeysBefore, jobForApprovalKey } from "./jobs";
import { agentGlobals, agentStore } from "./state";

/**
 * The numbered refs of these stored messages (oldest first), with the job store's view of every estimate and every
 * generation event (a job that finished after its run ended is only in the store), so every caller reads the same.
 */
export function conversationRefMap(storeScope: StoreScope, messages: readonly ChatMessage[]): ConversationRef[] {
  const store = agentStore(storeScope);
  const fresh = messages.map((m) =>
    m.events?.some((e) => e.type === "generation")
      ? { ...m, events: m.events.map((e) => (e.type === "generation" ? { ...e, job: store.getJob(e.job.id) ?? e.job } : e)) }
      : m,
  );
  const jobs: Record<string, GenJob | null> = {};
  for (const key of refApprovalKeys(fresh)) jobs[key] = jobForApprovalKey(storeScope, key);
  const numbered = conversationRefs(fresh, jobs);
  const derived = derivedResults(storeScope, fresh, jobs, numbered);
  return derived.length ? conversationRefs(withDerived(fresh, derived), jobs) : numbered;
}

/** At most this many fixes per conversation get a number; later ones get none (oldest first, so no number moves). */
export const DERIVED_REFS_MAX = 100;

/**
 * Fixes made from the chat's result cards ("Needs a fix": a remix of one numbered result, started by the browser, so
 * no stored event names it). Read only from what a finished fix leaves: its user item, whose generation provenance
 * names the job and its one source, and that job. Counted: a finished remix of exactly one source that the owner
 * started (not an agent, no canvas target) from a result of this conversation, or from a fix counted here (a fix of a
 * fix), made after the conversation started, whose approval key (or a key its re-price replaced) no other conversation
 * of this owner stored; oldest first. A failed fix leaves no item and gets no number, so nothing shifts when one fails.
 * Its event comes before any later card that shows the same image, so the image keeps one number; a card at or before
 * that point keeps the number it gave, and a job an estimate of this conversation numbers keeps that one. A fix made
 * while a turn runs is numbered after that turn's reply, once the run ends (the reply gains cards until then).
 * Not counted: a retry of a failed result (it resends the original request; nothing on the server links it to the card).
 * Stored items are read row by row: a row that does not parse is skipped, never fails the read.
 */
function derivedResults(
  storeScope: StoreScope,
  messages: readonly ChatMessage[],
  jobs: Readonly<Record<string, GenJob | null>>,
  numbered: readonly ConversationRef[],
): { slot: number; job: GenJob }[] {
  const first = messages[0];
  if (!first || !numbered.some((r) => r.kind === "result" && r.itemId)) return [];
  const seen = firstSeen(messages, jobs);
  // A result's item and the message that numbered it; a counted fix joins with its own slot (a fix of a fix).
  const parents = new Map(numbered.flatMap((r) => (r.kind === "result" && r.itemId && seen.has(r.itemId) ? [[r.itemId, seen.get(r.itemId)!] as const] : [])));
  // While a turn runs its reply still gains cards: a fix made during that turn waits for the run to end. (The runner
  // reads its map before it registers its run, so its own turn never hides anything.)
  const live = [...agentGlobals().runs.values()].some((r) => r.conversationId === first.conversationId && !r.closed);
  const turnStart = live ? messages.findLast((m) => m.role === "user")?.createdAt : undefined;
  const store = agentStore(storeScope);
  const rows = store.listGeneratedItemsSince(first.createdAt);
  const out: { slot: number; job: GenJob }[] = [];
  let slot = 0; // moves forward only: rows come oldest first
  for (const { itemId, createdAt, generation: g } of rows) {
    if (out.length >= DERIVED_REFS_MAX) break;
    if (turnStart && createdAt >= turnStart) break;
    if (g.mode !== "remix" || g.canvasId || g.sourceItemIds.length !== 1 || (g.sources?.length ?? 0) > 1) continue;
    const from = parents.get(g.sourceItemIds[0]!);
    if (from === undefined) continue;
    while (slot + 1 < messages.length && messages[slot + 1]!.createdAt <= createdAt) slot++;
    // Where it was made, and never before the message that numbered its source.
    const at = Math.max(slot, from);
    // A card at or before that point already gave the image its number: it keeps that one, and still counts as a
    // parent (a fix of it is counted). Decided before any job lookup.
    const shownAt = seen.get(itemId);
    if (shownAt !== undefined && shownAt <= at) {
      parents.set(itemId, shownAt);
      continue;
    }
    const job = store.getJob(g.jobId);
    if (!job || job.status !== "success" || job.itemId !== itemId || job.requestedBy !== "user" || job.canvasId) continue;
    // Priced and run in another conversation: that one's result, not a fix of this one's.
    if (job.approvalKey && store.approvalKeyInOtherConversation(first.conversationId, [job.approvalKey, ...approvalKeysBefore(storeScope, job.approvalKey)])) continue;
    out.push({ slot: at, job });
    parents.set(itemId, at);
  }
  return out;
}

/** The index of the first message that names each item: a card, a chat grid, a generation event, or an estimate whose job made it. */
function firstSeen(messages: readonly ChatMessage[], jobs: Readonly<Record<string, GenJob | null>>): Map<string, number> {
  const seen = new Map<string, number>();
  messages.forEach((m, i) => {
    for (const e of m.events ?? []) {
      const ids =
        e.type === "tool_result" ? (e.ok ? (e.items ?? []).map((it) => it.itemId) : [])
        : e.type === "panel" ? (e.libraryId === CHAT_LIBRARY_ID ? itemGridIds(e.source) : [])
        : e.type === "generation" ? [e.job.itemId]
        : e.type === "estimate" && e.estimate.approvalKey ? [jobs[e.estimate.approvalKey]?.itemId].filter((id): id is string => !!id)
        : [];
      for (const id of ids) if (id && !seen.has(id)) seen.set(id, i);
    }
  });
  return seen;
}

/**
 * Each fix as a generation event at the end of its slot message, so it is numbered where it happened: numbers given
 * before it stay, and later turns number after it. Messages are not added or reordered (estimate keys name their index).
 */
function withDerived(messages: readonly ChatMessage[], derived: readonly { slot: number; job: GenJob }[]): ChatMessage[] {
  const extra = new Map<number, GenJob[]>();
  for (const { slot, job } of derived) extra.set(slot, [...(extra.get(slot) ?? []), job]);
  return messages.map((m, i) => {
    const jobs = extra.get(i);
    return jobs ? { ...m, events: [...(m.events ?? []), ...jobs.map((job) => ({ type: "generation" as const, job }))] } : m;
  });
}

export const REFS_PROMPT_MAX = 300;
const REF_TITLE_MAX = 80;

export interface RefsPrompt {
  note: string;
  items: { n: number; kind: ConversationRef["kind"]; itemId: string | null; title: string | null; status: ConversationRef["status"] }[];
}

/** Numbers the user names in his message: plain digit runs ("use 3 and #12"), deduplicated, in order. */
export function namedNumbers(message: string): number[] {
  return [...new Set((message.match(/\d{1,7}/g) ?? []).map(Number).filter((n) => n >= 1))];
}

/**
 * The map as the model sees it. The budget goes first to picked numbers, then to numbers named in the message, then to
 * the newest; the list is in number order and numbers never change. Titles come from the store, clipped.
 */
export function refsPrompt(
  refs: readonly ConversationRef[],
  resolve: (itemId: string) => { title: string } | null,
  first: { picked?: readonly number[]; message?: string } = {},
  max = REFS_PROMPT_MAX,
): RefsPrompt | null {
  if (!refs.length) return null;
  const byN = new Map(refs.map((r) => [r.n, r]));
  const keep = new Set<number>();
  for (const n of [...(first.picked ?? []), ...namedNumbers(first.message ?? "")]) if (keep.size < max && byN.has(n)) keep.add(n);
  for (let i = refs.length - 1; i >= 0 && keep.size < max; i--) keep.add(refs[i]!.n);
  const shown = refs.filter((r) => keep.has(r.n));
  const items = shown.map((r) => {
    const title = r.itemId ? (resolve(r.itemId)?.title ?? null) : null;
    return { n: r.n, kind: r.kind, itemId: r.itemId, title: title && title.length > REF_TITLE_MAX ? `${title.slice(0, REF_TITLE_MAX)}…` : title, status: r.status };
  });
  const note =
    "Numbers the user sees on the references and results of this chat. Resolve a number he names here; never guess." +
    (shown.length < refs.length ? ` ${shown.length} of ${refs.length} are listed: the ones he picked or named, then the newest. Ask him about a number not listed.` : "");
  return { note, items };
}
