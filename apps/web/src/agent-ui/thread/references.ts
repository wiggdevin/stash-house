import { itemGridIds, type ChatMessage, type ConversationRef, type GenJob } from "@stash/schema";
import type { AssistantTurn, TurnPart } from "../thread";

/** Join the server snapshot to live and replayed cards. A tool call id alone repeats across turns. */
export function referenceIndex({ refs = [], messages }: { refs?: ConversationRef[]; messages: ChatMessage[] }) {
  const byKey = new Map(refs.map((r) => [r.key, r]));
  const byItem = new Map(refs.flatMap((r) => (r.itemId ? [[r.itemId, r] as const] : [])));
  const approval = new Map<string, ConversationRef>();
  const estimates = new Map<string, (ConversationRef | undefined)[]>();
  let eventIndex = 0;
  messages.forEach((message, i) => {
    const cards: (ConversationRef | undefined)[] = [];
    estimates.set(message.id, cards);
    for (const e of message.events) {
      if (e.type === "start") estimates.set(e.runId, cards);
      if (e.type === "estimate") {
        const key = e.estimate.approvalKey;
        const ref = byKey.get(e.callId ? `estimate:${i}:${e.callId}` : key ? `estimate:${key}` : `estimate:#${eventIndex}`);
        cards.push(ref);
        if (ref && key) approval.set(key, ref);
      }
      eventIndex++;
    }
  });
  const job = (j: GenJob) => byKey.get(`job:${j.id}`) ?? (j.approvalKey ? approval.get(j.approvalKey) : undefined) ?? byItem.get(j.itemId);
  function card(turn: AssistantTurn, part: TurnPart) {
    if (part.kind === "generation") return job(part.job);
    if (part.kind !== "estimate") return;
    if (part.estimate.approvalKey) return approval.get(part.estimate.approvalKey);
    const ordinal = turn.parts.filter((p) => p.kind === "estimate").indexOf(part);
    return estimates.get(turn.runId ?? turn.id)?.[ordinal];
  }
  function readyIn(turn: AssistantTurn) {
    const shown = new Set<ConversationRef | undefined>();
    for (const part of turn.parts) {
      if (part.kind === "tool" && part.status === "ok") part.items?.forEach((it) => shown.add(byItem.get(it.itemId)));
      if (part.kind === "panel" && part.libraryId === "chat") itemGridIds(part.source).forEach((id) => shown.add(byItem.get(id)));
      shown.add(card(turn, part));
    }
    return [...shown].filter((r): r is ConversationRef => r?.status === "ready" && !!r.itemId).sort((a, b) => a.n - b.n);
  }
  return { refs, byItem, card, job, readyIn };
}
