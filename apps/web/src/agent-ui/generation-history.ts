import { GenEstimateRequestSchema, GenEstimateSchema } from "@stash/schema";
import { z } from "zod";

// Only the browser's quotes and feedback live here. A restored key must still be checked with the server.
const jobId = z.string().regex(/^g_[0-9a-f]{32}$/);
const followUp = z.object({
  estimate: GenEstimateSchema.extend({ approvalKey: z.string().regex(/^a_[0-9a-f]{32}$/) }),
  request: GenEstimateRequestSchema,
  previousResult: z.string().optional(),
  parentJobId: jobId,
  action: z.enum(["fix", "retry"]),
});
export type FollowUp = z.infer<typeof followUp>;
const history = z.object({ cards: z.array(followUp).max(24), good: z.array(jobId).max(25) });
export type GenerationHistory = z.infer<typeof history>;

export function historyKey(actor: string | null, conversationId?: string, approvalKey?: string) {
  return conversationId && approvalKey ? JSON.stringify([actor, conversationId, approvalKey]) : null;
}

const STORAGE = "stash.gen.results.v1";
const LIMIT = 512 * 1024; // UTF-16 code units across all conversations, most recently edited cards first.
function entries(storage: string): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(storage);
    if (raw && raw.length <= LIMIT) {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    }
  } catch { /* Storage can be disabled or corrupt. */ }
  return {};
}

export function readHistory(key: string | null): GenerationHistory {
  const parsed = key && history.safeParse(entries(STORAGE)[key]);
  return parsed && parsed.success ? parsed.data : { cards: [], good: [] };
}

export function writeHistory(key: string | null, value: GenerationHistory) {
  if (!key) return;
  const recent = { cards: value.cards.slice(-24), good: value.good.slice(-25) };
  writeEntry(STORAGE, key, recent.cards.length || recent.good.length ? recent : null);
}

export function entryKeys(storage: string) {
  return Object.keys(entries(storage));
}

export function readEntry(storage: string, key: string): unknown {
  return entries(storage)[key];
}

export function writeEntry(storage: string, key: string, value: unknown) {
  const all = entries(storage);
  delete all[key];
  const next: Record<string, unknown> = {};
  if (value !== null) next[key] = value;
  let size = JSON.stringify(next).length;
  for (const [id, data] of Object.entries(all)) {
    size += JSON.stringify({ [id]: data }).length;
    if (size > LIMIT) break;
    next[id] = data;
  }
  try {
    const raw = JSON.stringify(next);
    if (raw.length <= LIMIT) localStorage.setItem(storage, raw);
  } catch { /* The mounted cards still work when storage is unavailable. */ }
}
