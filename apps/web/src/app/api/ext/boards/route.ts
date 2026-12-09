import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/** GET /api/ext/boards?q= (boards:read): user boards, recently changed first. POST `{title}` (boards:create). */
import { CreateBoardInputSchema } from "@stash/schema";
import { getStore } from "@stash/data";
import { z } from "zod";
import { badInput, guarded, readJson } from "@/library/server/http";
import { authenticate } from "@/ext-server/guard";

export const dynamic = "force-dynamic";
const NewBoard = z.strictObject({ title: CreateBoardInputSchema.shape.title });

async function handleGET(req: Request) {
  const auth = authenticate(req, "boards:read");
  if ("response" in auth) return auth.response;
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 100);
  const boards = getStore(requestStoreScope(req))
    .listBoards()
    .filter((b) => !q || b.title.toLowerCase().includes(q))
    .sort((a, b) => ((b.updatedAt ?? "") > (a.updatedAt ?? "") ? 1 : (b.updatedAt ?? "") < (a.updatedAt ?? "") ? -1 : 0))
    .map((b) => ({ id: b.id, title: b.title, parentId: b.parentId, count: b.itemCount }));
  return Response.json({ boards });
}

async function handlePOST(req: Request) {
  const auth = authenticate(req, "boards:create");
  if ("response" in auth) return auth.response;
  const parsed = NewBoard.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const b = getStore(requestStoreScope(req)).createBoard({ title: parsed.data.title });
  return Response.json({ board: { id: b.id, title: b.title, parentId: b.parentId, count: b.itemCount } }, { status: 201 });
}

const GET = guarded(handleGET);
const POST = guarded(handlePOST);

const scopedGET = scopedRoute("/api/ext/boards", "GET", GET);
export { scopedGET as GET };

const scopedPOST = scopedRoute("/api/ext/boards", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/boards");
