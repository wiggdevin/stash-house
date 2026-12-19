import { CreateBoardInputSchema } from "@stash/schema";
import { apiRoute, badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { allBoards } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { agentWrite, isAgentChangeRefused } from "../_agent-receipt";

const path = "/api/boards";
export const GET = apiRoute(path, "GET", (req) => Response.json({ boards: allBoards(storeOf(req)).map((b) => ({ ...b, writable: b.origin === "user" })) }));
export const POST = jsonRoute(path, "POST", CreateBoardInputSchema, (data, req) => {
  const store = storeOf(req), parentId = data.parentId ?? null;
  if (parentId !== null) {
    const parent = store.getBoard(parentId);
    if (!parent) return unavailableBoard(parentId);
    if (parent.parentId) return badInput("sub-boards nest one level only");
  }
  try {
    const board = agentWrite(req, store, () => store.createBoard({ ...data, parentId }), (b) => ({
      change: { action: "create_board", boardId: b.id }, label: `Created board "${b.title}"`,
    }));
    return Response.json({ board }, { status: 201 });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
