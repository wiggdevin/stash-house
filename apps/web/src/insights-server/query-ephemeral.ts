import { beginQueryAnalysis, EphemeralExpired, EphemeralRefused, queryFeatures, readEphemeral, setQueryFeatures, type EphemeralScope } from "@/ephemeral/media";
import { analyzeImageBytes } from "./analyze";
import { BadMediaError } from "./pixels";
import type { ImageFeatures, QueryFeatureLookup } from "./query";

/**
 * The image-search lookup over the ephemeral media service (apps/web/src/ephemeral). The first ask for a held query
 * image starts one analysis in the background and answers "pending"; the features are then kept on the handle, and
 * the bytes stay for the query's own time, so "Ask" still works. Unknown, foreign and expired handles look the same to the caller (the service's one EphemeralExpired):
 * all answer "expired", so a handle of another user is never confirmed.
 */
/** The model's time for a search someone waits on: under the ~15 s a results page asks for (library/ranked-page.ts). */
export const QUERY_MODEL_MS = 10_000;
type Failed = { failed: true };
const isFailed = (v: unknown): v is Failed => typeof v === "object" && v !== null && (v as Failed).failed === true;
const isFeatures = (v: unknown): v is ImageFeatures => typeof v === "object" && v !== null && Array.isArray((v as ImageFeatures).palette) && Array.isArray((v as ImageFeatures).descriptor);

const KEY = Symbol.for("stash.insights.query-inflight");
const inflight = (): Map<string, Promise<void>> => ((globalThis as { [KEY]?: Map<string, Promise<void>> })[KEY] ??= new Map());

async function analyse(scope: EphemeralScope, handle: string): Promise<void> {
  let bytes: Uint8Array, slot: { release(): void };
  // No free slot (or the image is gone): this ask stays "pending" and the next one tries again.
  try { slot = beginQueryAnalysis(scope, handle); } catch (e) { if (e instanceof EphemeralExpired || e instanceof EphemeralRefused) return; throw e; }
  try {
    try { bytes = readEphemeral(scope, handle, "query").data; } catch { return; }
    const features = await analyzeImageBytes(bytes, { caption: true, modelMs: QUERY_MODEL_MS });
    setQueryFeatures(scope, handle, features);
  } catch (e) {
    // Undecodable is final; anything else (decoder missing, a crash) is left for the next ask to try again.
    if (e instanceof BadMediaError) { try { setQueryFeatures(scope, handle, { failed: true } satisfies Failed); } catch { /* gone */ } }
    else console.warn("stash: image query analysis failed:", e instanceof Error ? e.message : e);
  } finally { slot.release(); }
}

/** Starts (once) the analysis of a held query image. Exported for tests that wait on it. */
export function analyseQueryImage(scope: EphemeralScope, handle: string): Promise<void> {
  const key = `${scope.workspaceId}\n${scope.userId}\n${handle}`, m = inflight();
  let p = m.get(key);
  if (!p) { p = analyse(scope, handle).finally(() => m.delete(key)); m.set(key, p); }
  return p;
}

export const ephemeralQueryLookup: QueryFeatureLookup = (storeScope, actor, handle) => {
  const scope: EphemeralScope = { workspaceId: storeScope.workspaceId, userId: actor };
  let held: unknown;
  try { held = queryFeatures(scope, handle); }
  catch (e) { if (e instanceof EphemeralExpired) return "expired"; throw e; }
  if (held === null) { void analyseQueryImage(scope, handle); return "pending"; }
  if (isFailed(held)) return "failed";
  return isFeatures(held) ? held : "failed";
};
