import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * Route handlers of the inspiration direction (wave 2 slice 2E). The integrator mounts them as one-line re-exports:
 *   apps/web/src/app/api/inspo/direction/route.ts   export { directionPOST as POST } from "@/inspo/handlers";
 *   apps/web/src/app/api/inspo/components/route.ts  export { componentsPOST as POST } from "@/inspo/handlers";
 *
 * Both are the person's own actions: loopback callers only, and a request with an agent run header is refused (403),
 * so an agent cannot spend the 21st.dev query or build directions behind the person's back.
 *
 * POST /api/inspo/direction  {itemIds: 2..5 ids}  → {direction: Direction, source: string (direction library v1)}
 * POST /api/inspo/components {q: string}          → ComponentSearch (results, or links only)
 */
import { getLibrary } from "@stash/data";
import { DIRECTION_REFS_MAX, type ItemSummary } from "@stash/schema";
import { z } from "zod";
import { DIRECTION_REFS_MIN, directionLibraryId, directionSource, directionVersion } from "@/genui/lib/direction/source";
import { findSummary } from "@/library/server/catalog";
import { badInput, guarded, readJson, rejectForeignCaller } from "@/library/server/http";
import { fontFacesFor } from "@/maker-canvas/font-faces";
import { buildDirection, DirectionInputError } from "./direction";
import { cleanQuery, searchComponents, type SearchDeps } from "./twentyfirst";

const ID = /^[A-Za-z0-9_:.-]{1,200}$/;
export const DirectionRequestSchema = z.strictObject({
  itemIds: z
    .array(z.string().regex(ID))
    .min(DIRECTION_REFS_MIN)
    .max(DIRECTION_REFS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, { message: "ids repeat" }),
});

function personOnly(req: Request): Response | null {
  const foreign = rejectForeignCaller(req);
  if (foreign) return foreign;
  if (req.headers.has("x-stash-agent-run")) return Response.json({ error: "forbidden: the person starts this, not the agent" }, { status: 403 });
  return null;
}

/** Library font families with local files: id set and lower-case family name → id. Rebuilt per library generation. */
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
  fontCache = { generated: lib.generated, local, byName };
  return fontCache;
}

export const directionPOST = guarded(async (req: Request) => {
  const refused = personOnly(req);
  if (refused) return refused;
  const parsed = DirectionRequestSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(`choose ${DIRECTION_REFS_MIN} to ${DIRECTION_REFS_MAX} references`);
  const refs: ItemSummary[] = [];
  for (const id of parsed.data.itemIds) {
    const s = findSummary(id, scopedStore(requestStoreScope(req)));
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

/** Tests swap the 21st.dev fetch and key here; the app uses the defaults (global fetch, env key at call time). */
const DEPS = Symbol.for("stash.inspo.21st.deps");
const deps = (): SearchDeps => (globalThis as { [DEPS]?: SearchDeps })[DEPS] ?? {};

export const componentsPOST = guarded(async (req: Request) => {
  const refused = personOnly(req);
  if (refused) return refused;
  const body = (await readJson(req, 4096)) as { q?: unknown } | null;
  const q = cleanQuery(body?.q);
  if (!q) return badInput("type what to look for");
  return Response.json(await searchComponents(q, deps()), { headers: { "cache-control": "no-store" } });
});
