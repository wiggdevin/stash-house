import { RESEARCH_RESULT_ID_PATTERN } from "@stash/schema";

type Json = Record<string, unknown>;
/** The provenance fields a research result carries and a save sends back, in the route's own form. */
const FIELDS = ["source", "query", "pageUrl", "retrievedAt", "alsoFoundIn"] as const;
/** At most this many result ids are remembered per run; the least recently seen go first. */
export const REMEMBERED_RESULTS_MAX = 500;
/** At most this many sightings of one result are remembered; the oldest go first. */
export const REMEMBERED_SIGHTINGS_MAX = 8;
/** At most this many forgotten ids are remembered as forgotten; past that, every id counts as possibly forgotten. */
const FORGOTTEN_MAX = 5000;

/**
 * What this run's research_web calls returned, by result id. One result id names a URL, and the same URL can come back
 * from several searches (another query, another source, the same search again later): each is a separate sighting
 * with its own provenance, and none replaces another. `lost` marks an id some of whose sightings were forgotten.
 */
export interface ResearchMemory {
  results: Map<string, { sightings: Json[]; lost: boolean }>;
  forgotten: Set<string>;
  /** more ids were forgotten than `forgotten` holds, so any id may have sightings that are gone */
  overflow: boolean;
}
export const researchMemory = (): ResearchMemory => ({ results: new Map(), forgotten: new Set(), overflow: false });

const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() || null : v === null ? null : undefined);
const instant = (v: unknown) => (typeof v === "string" ? Date.parse(v) : NaN);
const others = (v: unknown, source: unknown) =>
  Array.isArray(v) ? JSON.stringify([...new Set(v.filter((s) => typeof s === "string" && s !== source))].sort()) : undefined;
/** The fields a claim gives, each as the research route compares it. Undefined: not given. */
function given(p: Json) {
  return {
    source: p.source,
    query: "query" in p ? text(p.query) : undefined,
    pageUrl: "pageUrl" in p ? text(p.pageUrl) : undefined,
    retrievedAt: "retrievedAt" in p ? instant(p.retrievedAt) : undefined,
    alsoFoundIn: "alsoFoundIn" in p ? others(p.alsoFoundIn, p.source) : undefined,
  };
}
/** True when the sighting agrees with every field the claim gives. */
function fits(sighting: Json, claim: Json): boolean {
  const s = given(sighting), c = given(claim);
  return (Object.keys(c) as (keyof typeof c)[]).every((k) => c[k] === undefined || c[k] === s[k]);
}
const sameSighting = (a: Json, b: Json) => fits(a, b) && fits(b, a);

/** Remembers every result a research_web call returned as one more sighting of its id, for this run. */
export function rememberResearchProvenance(memory: ResearchMemory, response: unknown): void {
  const results = (response as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) return;
  for (const r of results) {
    const id = (r as Json | null)?.id, provenance = (r as Json | null)?.provenance;
    if (typeof id !== "string" || !RESEARCH_RESULT_ID_PATTERN.test(id) || !isObject(provenance) || typeof provenance.source !== "string") continue;
    const sighting = Object.fromEntries(FIELDS.filter((k) => k in provenance).map((k) => [k, structuredClone(provenance[k])]));
    const entry = memory.results.get(id) ?? { sightings: [], lost: memory.overflow || memory.forgotten.has(id) };
    memory.results.delete(id);
    memory.results.set(id, entry);
    if (!entry.sightings.some((s) => sameSighting(s, sighting))) entry.sightings.push(sighting);
    if (entry.sightings.length > REMEMBERED_SIGHTINGS_MAX) { entry.sightings.shift(); entry.lost = true; }
    if (memory.results.size > REMEMBERED_RESULTS_MAX) {
      const oldest = memory.results.keys().next().value!;
      memory.results.delete(oldest);
      if (memory.forgotten.size < FORGOTTEN_MAX) memory.forgotten.add(oldest);
      else memory.overflow = true;
    }
  }
}

/**
 * The provenance a save of `resultId` sends. The caller's own claim is never replaced: a field it gives is sent as
 * given. A field it leaves out is filled only from the one remembered sighting that agrees with everything it gives,
 * and only when no sighting of that id was forgotten. A resultId alone is filled only when this run saw that result
 * exactly once. Otherwise the claim goes as given, or none goes, and the route keeps the save unverified.
 */
export function provenanceForSave(memory: ResearchMemory | undefined, resultId: string | undefined, claim: unknown): unknown {
  const entry = resultId !== undefined ? memory?.results.get(resultId) : undefined;
  if (!entry || entry.lost) return claim;
  if (claim === undefined) return entry.sightings.length === 1 ? structuredClone(entry.sightings[0]) : undefined;
  if (!isObject(claim)) return claim;
  const matching = entry.sightings.filter((s) => fits(s, claim));
  if (matching.length !== 1) return claim;
  const filled: Json = {};
  for (const k of FIELDS) if (claim[k] === undefined && matching[0]![k] !== undefined) filled[k] = structuredClone(matching[0]![k]);
  return { ...filled, ...claim };
}
