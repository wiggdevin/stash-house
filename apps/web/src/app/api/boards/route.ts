import { createBoardWithChange } from "@stash/data";
import { CreateBoardInputSchema } from "@stash/schema";
import { apiRoute, badInput, jsonRoute, scopedOptions, storeOf } from "@/lib/api-kit";
import { allBoards } from "@/library/server/catalog";
import { unavailableBoard } from "@/library/server/http";
import { agentRunIdOf, agentWrite, changedRows, isAgentChangeRefused } from "../_agent-receipt";

const path = "/api/boards";
// `writable`: the board takes saves. Smart boards fill themselves from their rule, so they are not save targets.
export const GET = apiRoute(path, "GET", (req) => Response.json({ boards: allBoards(storeOf(req)).map((b) => ({ ...b, writable: b.origin === "user" && b.kind !== "smart" })) }));
export const POST = jsonRoute(path, "POST", CreateBoardInputSchema, (data, req) => {
  const store = storeOf(req), parentId = data.parentId ?? null;
  if (parentId !== null) {
    const parent = store.getBoard(parentId);
    if (!parent) return unavailableBoard(parentId);
    if (parent.parentId) return badInput("sub-boards nest one level only");
  }
  try {
    // A run's create records the exact board row (typed create_board): its undo refuses once the board was edited or
    // gained a sub-board or a save, and otherwise removes exactly that row.
    const input = { ...data, parentId };
    const { board } = agentWrite(req, store, () => (agentRunIdOf(req) !== null ? createBoardWithChange(store, input) : { board: store.createBoard(input), change: null }),
      ({ board: b, change }) => { const c = changedRows(change); return c ? { change: c, label: `Created board "${b.title}"` } : null; });
    return Response.json({ board }, { status: 201 });
  } catch (e) {
    if (isAgentChangeRefused(e)) return e.response();
    throw e;
  }
});
export const OPTIONS = scopedOptions(path);
