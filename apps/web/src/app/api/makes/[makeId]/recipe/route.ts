import { ApplyRecipeInputSchema, type ApplyRecipeResponse } from "@stash/schema";
import { applyRecipeOps, planRecipe, RecipeError } from "@stash/maker/recipe";
import { AgentHttpError } from "@/agent-server/errors";
import { getStore, parseJson, requestStoreScope, scopedOptions, scopedRoute } from "@/lib/api-kit";
import { findItem } from "@/library/server/catalog";
import { agentRun, checkAgentSources, clipRoute } from "@/maker/clip/server/route-kit";
import { loadClipMake, makeStore, timelineOf } from "@/maker/clip/server/state";

const path = "/api/makes/[makeId]/recipe";
export const POST = scopedRoute(path, "POST", clipRoute(async (req, makeId) => {
  const run = agentRun(req), body = await parseJson(req, ApplyRecipeInputSchema);
  if (!body.ok) return body.res;
  const input = body.data;
  await checkAgentSources(run, [{ itemId: input.itemId }]);
  const scope = requestStoreScope(req), make = loadClipMake(scope, makeId), item = findItem(input.itemId, getStore(scope));
  if (!item) throw new AgentHttpError(404, "recipe not found");
  if (item.kind !== "recipe" && item.kind !== "editing-tactic") throw new AgentHttpError(422, `a ${item.kind} is not a recipe or editing tactic`);
  const timeline = timelineOf(make);
  if (!timeline) throw new AgentHttpError(422, "this clip has no timeline yet; add a segment first");
  if (input.rev !== undefined && input.rev !== make.rev) return Response.json({ error: "the clip changed since you loaded it; reload to continue", rev: make.rev }, { status: 409 });
  const plan = planRecipe(item, input.stepIndexes);
  let next;
  try { next = applyRecipeOps(timeline, plan.applied.map((a) => a.op)); }
  catch (e) { if (e instanceof RecipeError) throw new AgentHttpError(422, e.message); throw e; }
  if ((input.dryRun ?? false) || plan.applied.length === 0) return Response.json({ ...plan, rev: make.rev, timeline: next, dryRun: true } satisfies ApplyRecipeResponse);
  const madeFrom = make.madeFrom.some((m) => m.itemId === item.id && m.role === "recipe") ? make.madeFrom : [...make.madeFrom, { itemId: item.id, part: null, role: "recipe" as const }];
  const saved = makeStore(scope).update(make.id, { spec: { ...(make.spec ?? {}), timeline: next }, madeFrom }, { expectRev: make.rev, bumpRev: true });
  return Response.json({ ...plan, rev: saved.rev, timeline: next, dryRun: false } satisfies ApplyRecipeResponse);
}));
export const OPTIONS = scopedOptions(path);
