import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/** GET|POST /api/boards (owner: A). Library boards are read-only; new boards are user boards. */
import { CreateBoardInputSchema } from "@stash/schema";
import { getStore } from "@stash/data";
import { allBoards } from "@/library/server/catalog";
import { unavailableBoard, badInput, readJson, rejectForeignCaller, guarded } from "@/library/server/http";

async function handleGET(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  return Response.json({ boards: allBoards(scopedStore(requestStoreScope(req))).map(board => ({ ...board, writable: board.origin === "user" })) });
}

async function handlePOST(req: Request) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const parsed = CreateBoardInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const store = getStore(requestStoreScope(req));
  const parentId = parsed.data.parentId ?? null;
  if (parentId !== null) {
    const parent = store.getBoard(parentId);
    if (!parent) return unavailableBoard(parentId);
    // Sub-boards nest one level, as on Savee (/boards/[boardSlug]/[subBoardSlug]).
    if (parent.parentId) return badInput("sub-boards nest one level only");
  }
  return Response.json({ board: store.createBoard({ ...parsed.data, parentId }) }, { status: 201 });
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);

const scopedGET = scopedRoute("/api/boards", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/boards", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/boards");
