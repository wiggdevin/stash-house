import { GenEstimateRequestSchema, GenEstimateSchema } from "@stash/schema";
import { z } from "zod";

const jobId = z.string().regex(/^g_[0-9a-f]{32}$/);
const followUp = z.object({
  estimate: GenEstimateSchema.extend({ approvalKey: z.string().regex(/^a_[0-9a-f]{32}$/) }),
  request: GenEstimateRequestSchema, previousResult: z.string().optional(), parentJobId: jobId, action: z.enum(["fix", "retry"]),
});
export type FollowUp = z.infer<typeof followUp>;
const history = z.object({ cards: z.array(followUp).max(24), good: z.array(jobId).max(25) });
export type GenerationHistory = z.infer<typeof history>;

export const historyKey = (actor: string | null, conversationId?: string, approvalKey?: string) =>
  conversationId && approvalKey ? JSON.stringify([actor, conversationId, approvalKey]) : null;

const STORAGE = "stash.gen.results.v1", LIMIT = 512 * 1024;
function entries(storage: string): Record<string, unknown> {
  try {
    const raw = localStorage.getItem(storage);
    if (raw && raw.length <= LIMIT) {
      const value = JSON.parse(raw);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    }
  } catch { /* ignore */ }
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

export const entryKeys = (storage: string) => Object.keys(entries(storage));
export const readEntry = (storage: string, key: string): unknown => entries(storage)[key];

export function writeEntry(storage: string, key: string, value: unknown) {
  const all = entries(storage);
  delete all[key];
  const next: Record<string, unknown> = value !== null ? { [key]: value } : {};
  let size = JSON.stringify(next).length;
  for (const [id, data] of Object.entries(all)) {
    size += JSON.stringify({ [id]: data }).length;
    if (size > LIMIT) break;
    next[id] = data;
  }
  try { const raw = JSON.stringify(next); if (raw.length <= LIMIT) localStorage.setItem(storage, raw); } catch { /* ignore */ }
}
