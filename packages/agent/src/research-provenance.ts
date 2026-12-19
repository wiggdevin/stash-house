import { RESEARCH_RESULT_ID_PATTERN } from "@stash/schema";

type Json = Record<string, unknown>;
/** The provenance fields a research result carries and a save sends back, in the route's own form. */
const FIELDS = ["source", "query", "pageUrl", "retrievedAt", "alsoFoundIn"] as const;
/** At most this many results are remembered per run; the oldest go first. */
export const REMEMBERED_RESULTS_MAX = 500;

/**
 * Remembers the provenance of every result a research_web call returned, by result id, for this run. The research
 * route verifies a save only when it carries the whole provenance of the result it saves, unchanged, so save_web_asset
 * sends this copy rather than whatever subset the agent passed along.
 */
export function rememberResearchProvenance(memory: Map<string, Json>, response: unknown): void {
  const results = (response as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return;
  for (const r of results) {
    const id = (r as Json | null)?.id, provenance = (r as Json | null)?.provenance;
    if (typeof id !== "string" || !RESEARCH_RESULT_ID_PATTERN.test(id) || !provenance || typeof provenance !== "object" || Array.isArray(provenance)) continue;
    const copy = Object.fromEntries(FIELDS.filter((k) => k in provenance).map((k) => [k, structuredClone((provenance as Json)[k])]));
    memory.delete(id);
    memory.set(id, copy);
    if (memory.size > REMEMBERED_RESULTS_MAX) memory.delete(memory.keys().next().value!);
  }
}
