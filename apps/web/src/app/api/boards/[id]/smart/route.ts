import { readSmartBoard, updateSmartRule } from "@stash/data";
import { UpdateSmartBoardInputSchema } from "@stash/schema";
import { apiRoute, jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { parseRule } from "@/library/server/smart-boards";
import { embedSmartText, smartBoardBody, smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/boards/[id]/smart";
type Ctx = { params: Promise<{ id: string }> };

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  return readSmartBoard(store, id) ? Response.json(smartBoardBody(store, id)) : notFound("not a smart board");
});
/** Replaces the rule. Pins and excludes survive. */
export const PATCH = jsonRoute(path, "PATCH", UpdateSmartBoardInputSchema, async ({ rule }, req, ctx: Ctx) => {
  const refused = smartRunRefusal(req);
  if (refused) return refused;
  const id = safeDecode((await ctx.params).id), store = storeOf(req), before = readSmartBoard(store, id);
  if (!before) return notFound("not a smart board");
  const keepVector = parseRule(before.ruleJson)?.semantic === rule.semantic;
  if (!updateSmartRule(store, id, JSON.stringify(rule), keepVector)) return notFound("not a smart board");
  await embedSmartText(store, id);
  return Response.json(smartBoardBody(store, id));
});
export const OPTIONS = scopedOptions(path);
