import { keepItem, readSmartBoard, setSmartPick } from "@stash/data";
import { SmartPickInputSchema } from "@stash/schema";
import { jsonRoute, notFound, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { itemExists } from "@/library/server/catalog";
import { smartBoardBody, smartRunRefusal } from "@/library/server/smart-routes";

const path = "/api/boards/[id]/smart/picks";
type Ctx = { params: Promise<{ id: string }> };
/** Pins an item in (`mode: "pin"`), keeps one out (`"exclude"`), or clears either (`null`). Both survive rule edits. */
export const PUT = jsonRoute(path, "PUT", SmartPickInputSchema, async ({ itemId, mode }, req, ctx: Ctx) => {
  const refused = smartRunRefusal(req);
  if (refused) return refused;
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  if (!readSmartBoard(store, id)) return notFound("not a smart board");
  if (mode !== null && !itemExists(itemId, store)) return notFound("unknown item");
  store.transaction(() => { setSmartPick(store, id, itemId, mode); if (mode === "pin") keepItem(store, itemId); });
  return Response.json(smartBoardBody(store, id));
});
export const OPTIONS = scopedOptions(path);
