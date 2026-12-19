import { getLibrary, getStore as scopedStore } from "@stash/data";
import { DIRECTION_REFS_MAX, type ItemSummary } from "@stash/schema";
import { z } from "zod";
import { liveRun } from "@/agent-server/state";
import { DIRECTION_REFS_MIN, directionLibraryId, directionSource, directionVersion } from "@/genui/lib/direction/source";
import { requestStoreScope } from "@/lib/auth/context";
import { findSummary } from "@/library/server/catalog";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";
import { fontFacesFor } from "@/maker-canvas/font-faces";
import { buildDirection, DirectionInputError } from "./direction";
import { cleanQuery, searchComponents, type SearchDeps } from "./twentyfirst";

const DirectionRequestSchema = z.strictObject({
  itemIds: z.array(z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/)).min(DIRECTION_REFS_MIN).max(DIRECTION_REFS_MAX).refine((ids) => new Set(ids).size === ids.length, { message: "ids repeat" }),
});

function personOnly(req: Request): Response | null {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  const runId = req.headers.get("x-stash-agent-run");
  if (!runId) return null;
  if (process.env.STASH_AUTH_MODE !== "google") {
    const run = liveRun(runId);
    if (run && !run.agentName.startsWith("byoa.")) return null;
  }
  return Response.json({ error: "forbidden: the person starts this, not the agent" }, { status: 403 });
}

let fontCache: { generated: string; local: Set<string>; byName: Map<string, string> } | null = null;
function fontIndex() {
  const lib = getLibrary();
  if (fontCache?.generated === lib.generated) return fontCache;
  const local = new Set<string>();
  const byName = new Map<string, string>();
  for (const s of lib.summaries()) {
    if (s.kind !== "font-family") continue;
    const item = lib.item(s.id);
    if (!item || !fontFacesFor(item).length) continue;
    local.add(s.id);
    for (const name of [s.title, ...s.typefaces]) {
      const k = name.trim().toLowerCase();
      if (k && !byName.has(k)) byName.set(k, s.id);
    }
  }
  return (fontCache = { generated: lib.generated, local, byName });
}

export const directionPOST = guarded(async (req: Request) => {
  const refused = personOnly(req);
  if (refused) return refused;
  const parsed = DirectionRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(`choose ${DIRECTION_REFS_MIN} to ${DIRECTION_REFS_MAX} references`);
  const store = scopedStore(requestStoreScope(req));
  const refs: ItemSummary[] = [];
  for (const id of parsed.data.itemIds) {
    const s = findSummary(id, store);
    if (!s) return Response.json({ error: "a reference no longer exists" }, { status: 404 });
    refs.push(s);
  }
  const fonts = fontIndex();
  try {
    const direction = buildDirection(refs, { hasLocalFiles: (id) => fonts.local.has(id), byName: (n) => fonts.byName.get(n) ?? null });
    return Response.json({ direction, libraryId: directionLibraryId, version: directionVersion, source: directionSource(direction) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof DirectionInputError) return badInput(e.message);
    throw e;
  }
});

const DEPS = Symbol.for("stash.inspo.21st.deps");
export const componentsPOST = guarded(async (req: Request) => {
  const refused = personOnly(req);
  if (refused) return refused;
  const q = cleanQuery(((await readJson(req, 4096)) as { q?: unknown } | null)?.q);
  if (!q) return badInput("type what to look for");
  return Response.json(await searchComponents(q, (globalThis as { [DEPS]?: SearchDeps })[DEPS] ?? {}), { headers: { "cache-control": "no-store" } });
});
