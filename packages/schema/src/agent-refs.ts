import { z } from "zod";
import type { ChatEvent } from "./agent";
import type { GenJob } from "./generation";

const CONVERSATION_REF_SOURCES = ["search", "view", "estimate", "generation"] as const;
export type ConversationRefSource = (typeof CONVERSATION_REF_SOURCES)[number];
export interface ConversationRef {
  n: number;
  kind: "reference" | "result";
  itemId: string | null;
  part: string | null;
  status: "ready" | "pending" | "failed";
  source: ConversationRefSource;
  key: string;
  /** Set while a picture is being made, to tell it from an estimate nobody has run. */
  running?: true;
}
export interface ConversationRefMessage { events: readonly ChatEvent[]; }

export const ConversationRefSchema = z.object({
  n: z.number().int().min(1), kind: z.enum(["reference", "result"]),
  itemId: z.string().nullable(), part: z.string().nullable(),
  status: z.enum(["ready", "pending", "failed"]), source: z.enum(CONVERSATION_REF_SOURCES), key: z.string(), running: z.literal(true).optional(),
});
export const PICKED_REFS_MAX = 40;
export const PickedRefsSchema = z.array(z.number().int().min(1).max(1_000_000)).min(1).max(PICKED_REFS_MAX);

const ITEM_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
export const CHAT_LIBRARY_ID = "chat";

export function itemGridIds(source: string): string[] {
  if (source.length > 2048) return [];
  const call = /^\s*root\s*=\s*ItemGrid\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return [];
  let args: unknown;
  try { args = JSON.parse(`[${call[1]}]`); } catch { return []; }
  if (!Array.isArray(args) || args.length !== 1) return [];
  const ids: unknown = args[0];
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 24) return [];
  return ids.every((id): id is string => typeof id === "string" && ITEM_ID.test(id)) ? ids : [];
}

type Job = Pick<GenJob, "id" | "status" | "itemId" | "approvalKey" | "outcome">;
interface Building extends ConversationRef { keys?: string[]; refused?: boolean; job?: Job; }

const jobState = (job: Job): Pick<ConversationRef, "status" | "itemId" | "running"> =>
  job.status === "success" && job.outcome !== "unknown" ? { status: "ready", itemId: job.itemId }
    : job.status === "failure" || job.outcome === "unknown" ? { status: "failed", itemId: null }
    : { status: "pending", itemId: null, running: true };

export function conversationRefs(
  messages: readonly ConversationRefMessage[],
  jobsByKey: Readonly<Record<string, Job | null | undefined>> = {},
): ConversationRef[] {
  const events = messages.flatMap((m, mi) => m.events.map((e) => [mi, e] as const));
  const estimateKeys = new Set<string>();
  for (const [, e] of events) if (e.type === "estimate" && e.estimate.approvalKey) estimateKeys.add(e.estimate.approvalKey);

  const refs: Building[] = [];
  const byItem = new Map<string, Building>(), byKey = new Map<string, Building>(), byJob = new Map<string, Building>();
  const add = (r: Omit<Building, "n">): Building => {
    const ref = { ...r, n: refs.length + 1 } as Building;
    refs.push(ref);
    byKey.set(ref.key, ref);
    return ref;
  };
  const shown = (itemId: string, source: ConversationRefSource) => {
    if (ITEM_ID.test(itemId) && !byItem.has(itemId))
      byItem.set(itemId, add({ kind: "reference", itemId, part: null, status: "ready", source, key: `item:${itemId}` }));
  };
  const linkJob = (ref: Building, job: Job) => {
    ref.job = job;
    byJob.set(job.id, ref);
    if (ITEM_ID.test(job.itemId) && !byItem.has(job.itemId)) byItem.set(job.itemId, ref);
  };

  events.forEach(([mi, e], i) => {
    if (e.type === "tool_result") {
      if (e.ok) for (const it of e.items ?? []) shown(it.itemId, e.name === "view_items" ? "view" : "search");
    } else if (e.type === "panel") {
      if (e.libraryId === CHAT_LIBRARY_ID) for (const id of itemGridIds(e.source)) shown(id, "search");
    } else if (e.type === "estimate") {
      const approval = e.estimate.approvalKey ?? null;
      const key = e.callId ? `estimate:${mi}:${e.callId}` : approval ? `estimate:${approval}` : `estimate:#${i}`;
      const ref = byKey.get(key) ?? add({ kind: "result", itemId: null, part: null, status: "pending", source: "estimate", key, keys: [] });
      if (approval && !ref.keys!.includes(approval)) ref.keys!.push(approval);
      ref.refused = !e.estimate.allowed;
      const known = approval ? jobsByKey[approval] : null;
      if (known && !byJob.has(known.id)) linkJob(ref, known);
    } else if (e.type === "generation") {
      const job = e.job;
      const known = byJob.get(job.id);
      if (known) { known.job = job; return; }
      const owner = job.approvalKey && estimateKeys.has(job.approvalKey) ? refs.find((r) => r.keys?.includes(job.approvalKey!)) : undefined;
      linkJob(owner ?? add({ kind: "result", itemId: null, part: null, status: "pending", source: "generation", key: `job:${job.id}` }), job);
    }
  });

  return refs.map(({ keys, refused, job, ...ref }) => {
    if (ref.kind !== "result") return ref;
    const latest = [...(keys ?? [])].reverse().map((k) => jobsByKey[k]).find((j): j is Job => !!j) ?? job;
    return latest ? { ...ref, ...jobState(latest) } : { ...ref, status: refused ? "failed" : "pending", itemId: null };
  });
}

export function refApprovalKeys(messages: readonly ConversationRefMessage[]): string[] {
  const keys = new Set<string>();
  for (const m of messages) for (const e of m.events) if (e.type === "estimate" && e.estimate.approvalKey) keys.add(e.estimate.approvalKey);
  return [...keys];
}
