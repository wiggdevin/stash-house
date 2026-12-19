import { CHAT_LIBRARY_ID, conversationRefs, itemGridIds, refApprovalKeys, type ChatMessage, type ConversationRef, type GenJob, type StoreScope } from "@stash/schema";
import { approvalKeysBefore, jobForApprovalKey } from "./jobs";
import { agentGlobals, agentStore } from "./state";

export const DERIVED_REFS_MAX = 100;
export const REFS_PROMPT_MAX = 300;
const REF_TITLE_MAX = 80;

export interface RefsPrompt {
  note: string;
  items: { n: number; kind: ConversationRef["kind"]; itemId: string | null; title: string | null; status: ConversationRef["status"] }[];
}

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

function derivedResults(storeScope: StoreScope, messages: readonly ChatMessage[], jobs: Readonly<Record<string, GenJob | null>>, numbered: readonly ConversationRef[]): { slot: number; job: GenJob }[] {
  const first = messages[0];
  if (!first || !numbered.some((r) => r.kind === "result" && r.itemId)) return [];
  const seen = firstSeen(messages, jobs);
  const parents = new Map(numbered.flatMap((r) => (r.kind === "result" && r.itemId && seen.has(r.itemId) ? [[r.itemId, seen.get(r.itemId)!] as const] : [])));
  const live = [...agentGlobals().runs.values()].some((r) => r.conversationId === first.conversationId && !r.closed);
  const turnStart = live ? messages.findLast((m) => m.role === "user")?.createdAt : undefined;
  const store = agentStore(storeScope);
  const out: { slot: number; job: GenJob }[] = [];
  let slot = 0;
  for (const { itemId, createdAt, generation: g } of store.listGeneratedItemsSince(first.createdAt)) {
    if (out.length >= DERIVED_REFS_MAX) break;
    if (turnStart && createdAt >= turnStart) break;
    if (g.mode !== "remix" || g.canvasId || g.sourceItemIds.length !== 1 || (g.sources?.length ?? 0) > 1) continue;
    const from = parents.get(g.sourceItemIds[0]!);
    if (from === undefined) continue;
    while (slot + 1 < messages.length && messages[slot + 1]!.createdAt <= createdAt) slot++;
    const at = Math.max(slot, from);
    const shownAt = seen.get(itemId);
    if (shownAt !== undefined && shownAt <= at) { parents.set(itemId, shownAt); continue; }
    const job = store.getJob(g.jobId);
    if (!job || job.status !== "success" || job.itemId !== itemId || job.requestedBy !== "user" || job.canvasId) continue;
    if (job.approvalKey && store.approvalKeyInOtherConversation(first.conversationId, [job.approvalKey, ...approvalKeysBefore(storeScope, job.approvalKey)])) continue;
    out.push({ slot: at, job });
    parents.set(itemId, at);
  }
  return out;
}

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

function withDerived(messages: readonly ChatMessage[], derived: readonly { slot: number; job: GenJob }[]): ChatMessage[] {
  const extra = new Map<number, GenJob[]>();
  for (const { slot, job } of derived) extra.set(slot, [...(extra.get(slot) ?? []), job]);
  return messages.map((m, i) => {
    const jobs = extra.get(i);
    return jobs ? { ...m, events: [...(m.events ?? []), ...jobs.map((job) => ({ type: "generation" as const, job }))] } : m;
  });
}

export const namedNumbers = (message: string): number[] =>
  [...new Set((message.match(/\d{1,7}/g) ?? []).map(Number).filter((n) => n >= 1))];

export function refsPrompt(refs: readonly ConversationRef[], resolve: (itemId: string) => { title: string } | null, first: { picked?: readonly number[]; message?: string } = {}, max = REFS_PROMPT_MAX): RefsPrompt | null {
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
  const note = "Numbers the user sees on the references and results of this chat. Resolve a number he names here; never guess." +
    (shown.length < refs.length ? ` ${shown.length} of ${refs.length} are listed: the ones he picked or named, then the newest. Ask him about a number not listed.` : "");
  return { note, items };
}
