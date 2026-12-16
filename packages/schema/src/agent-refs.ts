/**
 * Conversation reference numbers ("the tone of number 3, the colours of 5"). One pure function from a conversation's
 * stored events to numbered refs, shared by the chat UI and the agent server, so both show and resolve the same
 * numbers.
 *
 * What gets a number, in order of first appearance in the events:
 * - every item on an ok `tool_result` card list (`items`): search_library, get_board and place_item cards
 *   (source "search") and view_items (source "view"). These are the cards the chat renders. Raw tool hits that never
 *   became a card (past the card cap, or not in the store) are not in the events, so they get no number.
 * - every item of a chat `ItemGrid` panel (source "search": it is shown like a card list).
 * - every generation estimate (source "estimate", kind "result"): it reserves its number when the estimate appears,
 *   before any job exists. Re-priced estimates of one tool call share the number.
 * - a `generation` event for a job no estimate of this conversation led to (source "generation", kind "result").
 *
 * Rules: numbers start at 1; an item keeps its first number however often it appears again; numbers are never reused
 * or renumbered. `jobsByKey` (approval key -> the job it led to, from the job store, re-prices followed) is part of the
 * input: an estimate whose job is known claims that job's item id when the estimate is numbered, so a later card of
 * the generated image (Run clicked after the turn ended, then "look at the results") reuses the estimate's number and
 * every later number stays where it is. No clock and no process state: the same input always gives the same refs.
 *
 * One snapshot, two readers: the server builds `jobsByKey` from its job store (runner and GET
 * /api/agent/conversations/:id, which returns the computed map as `refs`). The chat UI shows and sends the numbers of
 * that `refs` map. It must not number from partial local job state (a card's own polling): a job the UI has not heard
 * of would number the generated item twice and move every later number.
 */
import { z } from "zod";
import type { ChatEvent } from "./agent";
import type { GenJob } from "./generation";

export const CONVERSATION_REF_SOURCES = ["search", "view", "estimate", "generation"] as const;
export type ConversationRefSource = (typeof CONVERSATION_REF_SOURCES)[number];

export interface ConversationRef {
  /** 1-based, stable for the whole conversation. */
  n: number;
  /** reference = a library item shown in the chat; result = a generation (estimate or job). */
  kind: "reference" | "result";
  /** null while a result is pending, and for a failed result. */
  itemId: string | null;
  /** Always null today: the chat shows whole items. Kept so a part pick can be numbered later without a shape change. */
  part: string | null;
  status: "ready" | "pending" | "failed";
  source: ConversationRefSource;
  /**
   * What produced it: `item:<itemId>`, `estimate:<message>:<callId>` (call ids repeat across turns with some drivers,
   * so the message's position scopes them; or `estimate:<approvalKey>`), or `job:<jobId>`.
   */
  key: string;
}

/** A stored message (ChatMessage) or a live turn, in stored order: its id is not used for numbering. */
export interface ConversationRefMessage {
  events: readonly ChatEvent[];
}

export const ConversationRefSchema = z.object({
  n: z.number().int().min(1),
  kind: z.enum(["reference", "result"]),
  itemId: z.string().nullable(),
  part: z.string().nullable(),
  status: z.enum(["ready", "pending", "failed"]),
  source: z.enum(CONVERSATION_REF_SOURCES),
  key: z.string(),
});

/** pickedRefs on a ChatRequest: at most this many numbers. */
export const PICKED_REFS_MAX = 40;
export const PickedRefsSchema = z.array(z.number().int().min(1).max(1_000_000)).min(1).max(PICKED_REFS_MAX);

const ITEM_ID = /^[A-Za-z0-9_:.-]{1,200}$/;
/** The chat panel library: its ItemGrid panels number the items they show. */
export const CHAT_LIBRARY_ID = "chat";
const ITEM_GRID_MAX = 24;

/**
 * Item ids of a chat ItemGrid panel source (`root = ItemGrid(["id", ...])`), or [] for anything else. As strict as
 * the chat library's own parser (genui/lib/chat/source.ts): one root call, one JSON array of 1..24 ids.
 */
export function itemGridIds(source: string): string[] {
  if (source.length > 2048) return [];
  const call = /^\s*root\s*=\s*ItemGrid\s*\(([\s\S]*)\)\s*$/.exec(source);
  if (!call) return [];
  let args: unknown;
  try {
    args = JSON.parse(`[${call[1]}]`);
  } catch {
    return [];
  }
  if (!Array.isArray(args) || args.length !== 1) return [];
  const ids: unknown = args[0];
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > ITEM_GRID_MAX) return [];
  return ids.every((id): id is string => typeof id === "string" && ITEM_ID.test(id)) ? ids : [];
}

type Job = Pick<GenJob, "id" | "status" | "itemId" | "approvalKey" | "outcome">;

interface Building extends ConversationRef {
  /** Estimate refs: every approval key its estimates carried. */
  keys?: string[];
  /** Estimate refs: the last estimate was refused (over the cap). */
  refused?: boolean;
  /** The latest job state seen in the events. */
  job?: Job;
}

function jobState(job: Job): Pick<ConversationRef, "status" | "itemId"> {
  if (job.status === "success" && job.outcome !== "unknown") return { status: "ready", itemId: job.itemId };
  if (job.status === "failure" || job.outcome === "unknown") return { status: "failed", itemId: null };
  return { status: "pending", itemId: null };
}

/** The numbered refs of one conversation, ordered by `n`. */
export function conversationRefs(
  messages: readonly ConversationRefMessage[],
  jobsByKey: Readonly<Record<string, Job | null | undefined>> = {},
): ConversationRef[] {
  const events = messages.flatMap((m, mi) => m.events.map((e) => [mi, e] as const));
  // Pass 1: every approval key an estimate carried, so a generation event of that key joins its estimate's number.
  const estimateKeys = new Set<string>();
  for (const [, e] of events) if (e.type === "estimate" && e.estimate.approvalKey) estimateKeys.add(e.estimate.approvalKey);

  const refs: Building[] = [];
  const byItem = new Map<string, Building>();
  const byKey = new Map<string, Building>();
  const byJob = new Map<string, Building>();
  const add = (r: Omit<Building, "n">): Building => {
    const ref = { ...r, n: refs.length + 1 } as Building;
    refs.push(ref);
    byKey.set(ref.key, ref);
    return ref;
  };
  const shown = (itemId: string, source: ConversationRefSource) => {
    if (!ITEM_ID.test(itemId) || byItem.has(itemId)) return;
    byItem.set(itemId, add({ kind: "reference", itemId, part: null, status: "ready", source, key: `item:${itemId}` }));
  };
  const linkJob = (ref: Building, job: Job) => {
    ref.job = job;
    byJob.set(job.id, ref);
    // The job's item id is allocated before it runs: when that item shows up later, it keeps this number.
    if (ITEM_ID.test(job.itemId) && !byItem.has(job.itemId)) byItem.set(job.itemId, ref);
  };

  events.forEach(([mi, e], i) => {
    switch (e.type) {
      case "tool_result":
        if (e.ok) for (const it of e.items ?? []) shown(it.itemId, e.name === "view_items" ? "view" : "search");
        break;
      case "panel":
        if (e.libraryId === CHAT_LIBRARY_ID) for (const id of itemGridIds(e.source)) shown(id, "search");
        break;
      case "estimate": {
        const approval = e.estimate.approvalKey ?? null;
        const key = e.callId ? `estimate:${mi}:${e.callId}` : approval ? `estimate:${approval}` : `estimate:#${i}`;
        const ref =
          byKey.get(key) ??
          add({ kind: "result", itemId: null, part: null, status: "pending", source: "estimate", key, keys: [] });
        if (approval && !ref.keys!.includes(approval)) ref.keys!.push(approval);
        ref.refused = !e.estimate.allowed;
        // The job this estimate led to, known to the job store: claim its item now, before later cards are numbered.
        const known = approval ? jobsByKey[approval] : null;
        if (known && !byJob.has(known.id)) linkJob(ref, known);
        break;
      }
      case "generation": {
        const job = e.job;
        const known = byJob.get(job.id);
        if (known) {
          known.job = job;
          break;
        }
        const owner = job.approvalKey && estimateKeys.has(job.approvalKey) ? refs.find((r) => r.keys?.includes(job.approvalKey!)) : undefined;
        linkJob(owner ?? add({ kind: "result", itemId: null, part: null, status: "pending", source: "generation", key: `job:${job.id}` }), job);
        break;
      }
      default:
        break;
    }
  });

  return refs.map(({ keys, refused, job, ...ref }) => {
    if (ref.kind !== "result") return ref;
    // The job store is newer than the events: a job that finished after its run ended is only there.
    const stored = [...(keys ?? [])].reverse().map((k) => jobsByKey[k]).find((j): j is Job => !!j);
    const latest = stored ?? job;
    if (latest) return { ...ref, ...jobState(latest) };
    return { ...ref, status: refused ? "failed" : "pending", itemId: null };
  });
}

/** Approval keys of this conversation's estimates whose job state the events may not hold (the server looks them up). */
export function refApprovalKeys(messages: readonly ConversationRefMessage[]): string[] {
  const keys = new Set<string>();
  for (const m of messages) for (const e of m.events) if (e.type === "estimate" && e.estimate.approvalKey) keys.add(e.estimate.approvalKey);
  return [...keys];
}
