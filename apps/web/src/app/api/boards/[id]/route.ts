import { readAuthConfig } from "@/lib/auth/config";
import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/** GET|PATCH|DELETE /api/boards/:id (owner: A). Only user boards change; library boards answer 404 to writes. */
import { UpdateBoardInputSchema } from "@stash/schema";
import { getStore } from "@stash/data";
import { childBoards, findBoard, itemExists } from "@/library/server/catalog";
import { badInput, notFound, readJson, safeDecode, rejectForeignCaller, guarded } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const board = findBoard(id, scopedStore(requestStoreScope(req)));
  if (!board) return notFound("unknown board");
  return Response.json({ board, children: board.origin === "user" ? childBoards(id, scopedStore(requestStoreScope(req))) : [] });
}

async function handlePATCH(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  const parsed = UpdateBoardInputSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  if (parsed.data.cover && !itemExists(parsed.data.cover, scopedStore(requestStoreScope(req)))) return readAuthConfig().mode === "google" ? notFound() : badInput(`unknown cover item ${parsed.data.cover}`);
  const board = getStore(requestStoreScope(req)).updateBoard(id, parsed.data);
  if (!board) return notFound("unknown user board");
  return Response.json({ board });
}

async function handleDELETE(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  if (!getStore(requestStoreScope(req)).deleteBoard(id)) return notFound("unknown user board");
  return Response.json({ deleted: id });
}

const GET = guarded(handleGET);
const PATCH = guarded(handlePATCH);
const DELETE = guarded(handleDELETE);

const scopedGET = scopedRoute("/api/boards/[id]", "GET", GET);
export { scopedGET as GET };

const scopedPATCH = scopedRoute("/api/boards/[id]", "PATCH", PATCH);
export { scopedPATCH as PATCH };

const scopedDELETE = scopedRoute("/api/boards/[id]", "DELETE", DELETE);
export { scopedDELETE as DELETE };

export const OPTIONS = scopedOptions("/api/boards/[id]");
