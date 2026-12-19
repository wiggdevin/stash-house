import { CreateBoardInputSchema } from "@stash/schema";
import { apiRoute, badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { allBoards } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { recordAgentChange } from "../_agent-receipt";

const path = "/api/boards";
export const GET = apiRoute(path, "GET", (req) => Response.json({ boards: allBoards(storeOf(req)).map((b) => ({ ...b, writable: b.origin === "user" })) }));
export const POST = jsonRoute(path, "POST", CreateBoardInputSchema, (data, req) => {
  const store = storeOf(req), parentId = data.parentId ?? null;
  if (parentId !== null) {
    const parent = store.getBoard(parentId);
    if (!parent) return unavailableBoard(parentId);
    if (parent.parentId) return badInput("sub-boards nest one level only");
  }
  const board = store.createBoard({ ...data, parentId });
  recordAgentChange(req, { action: "create_board", boardId: board.id }, `Created board "${board.title}"`);
  return Response.json({ board }, { status: 201 });
});
export const OPTIONS = scopedOptions(path);
