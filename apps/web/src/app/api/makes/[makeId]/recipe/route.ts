import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST: apply a recipe or editing tactic to the clip's timeline (ApplyRecipeInput). Only structured fields become
 * operations (planRecipe); recipe text is never read as instructions. `dryRun` answers the plan and the would-be
 * timeline without writing. 409 when `rev` is stale. Owner: Maker-E.
 */
import { ApplyRecipeInputSchema, type ApplyRecipeResponse } from "@stash/schema";
import { applyRecipeOps, planRecipe, RecipeError } from "@stash/maker/recipe";
import { AgentHttpError } from "@/agent-server/errors";
import { findItem } from "@/library/server/catalog";
import { badInput, readJson } from "@/library/server/http";
import { agentRun, checkAgentSources, clipRoute } from "@/maker/clip/server/route-kit";
import { loadClipMake, makeStore, timelineOf } from "@/maker/clip/server/state";

const POST = clipRoute(async (req, makeId) => {
  const run = agentRun(req);
  const parsed = ApplyRecipeInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const input = parsed.data;
  await checkAgentSources(run, [{ itemId: input.itemId }]);
  const make = loadClipMake(requestStoreScope(req), makeId);
  const item = findItem(input.itemId, scopedStore(requestStoreScope(req)));
  if (!item) throw new AgentHttpError(404, "recipe not found");
  if (item.kind !== "recipe" && item.kind !== "editing-tactic") throw new AgentHttpError(422, `a ${item.kind} is not a recipe or editing tactic`);
  const timeline = timelineOf(make);
  if (!timeline) throw new AgentHttpError(422, "this clip has no timeline yet; add a segment first");
  if (input.rev !== undefined && input.rev !== make.rev) {
    return Response.json({ error: "the clip changed since you loaded it; reload to continue", rev: make.rev }, { status: 409 });
  }
  const plan = planRecipe(item, input.stepIndexes);
  let next;
  try {
    next = applyRecipeOps(timeline, plan.applied.map((a) => a.op));
  } catch (e) {
    if (e instanceof RecipeError) throw new AgentHttpError(422, e.message);
    throw e;
  }
  const dryRun = input.dryRun ?? false;
  if (dryRun || plan.applied.length === 0) {
    return Response.json({ ...plan, rev: make.rev, timeline: next, dryRun: true } satisfies ApplyRecipeResponse);
  }
  // The recipe that shaped this clip is part of its provenance (audit 2026-12-09 #96).
  const madeFrom = make.madeFrom.some((m) => m.itemId === item.id && m.role === "recipe") ? make.madeFrom : [...make.madeFrom, { itemId: item.id, part: null, role: "recipe" as const }];
  const saved = makeStore(requestStoreScope(req)).update(make.id, { spec: { ...(make.spec ?? {}), timeline: next }, madeFrom }, { expectRev: make.rev, bumpRev: true });
  return Response.json({ ...plan, rev: saved.rev, timeline: next, dryRun: false } satisfies ApplyRecipeResponse);
});

const scopedPOST = scopedRoute("/api/makes/[makeId]/recipe", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/makes/[makeId]/recipe");
