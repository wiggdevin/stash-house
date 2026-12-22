import { createSmartBoard } from "@stash/data";
import { CreateSmartBoardInputSchema } from "@stash/schema";
import { badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { unavailableBoard } from "@/library/server/http";
import { smartBoardBody, smartRunRefusal, embedSmartText } from "@/library/server/smart-routes";

const path = "/api/boards/smart";
/** Creates a smart board: an ordinary board row plus its rule. A semantic rule's text is embedded now when the local model answers, else later. */
export const POST = jsonRoute(path, "POST", CreateSmartBoardInputSchema, async (data, req) => {
  const refused = smartRunRefusal(req);
  if (refused) return refused;
  const store = storeOf(req), parentId = data.parentId ?? null;
  if (parentId !== null) {
    const parent = store.getBoard(parentId);
    if (!parent) return unavailableBoard(parentId);
    if (parent.parentId) return badInput("sub-boards nest one level only");
  }
  const { rule, ...board } = data, made = createSmartBoard(store, { ...board, parentId }, JSON.stringify(rule));
  await embedSmartText(store, made.id);
  return Response.json(smartBoardBody(store, made.id), { status: 201 });
});
export const OPTIONS = scopedOptions(path);
