import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import type { StoreScope } from "@stash/schema";
import { getStore as scopedStore } from "@stash/data";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * GET/PUT /api/boards/:id/prefs: the board's sort (BOARD_SORTS) and random seed. Any known board (library boards
 * included: the prefs are the viewer's, not the board's). PUT {sort, seed?}; "random" without a seed reshuffles.
 * Owner: Maker-B.
 */
import { z } from "zod";
import { BoardSortSchema, MADE_BOARD_ID } from "@stash/schema";
import { getBoardPrefs, getStore, setBoardPrefs } from "@stash/data";
import { findBoard } from "@/library/server/catalog";
import { badInput, guarded, notFound, readJson, rejectForeignCaller, safeDecode } from "@/library/server/http";

type Ctx = { params: Promise<{ id: string }> };

const PutPrefsSchema = z.strictObject({ sort: BoardSortSchema, seed: z.number().int().nonnegative().max(0xffffffff).optional() });

const known = (storeScope: StoreScope, id: string) => id === MADE_BOARD_ID || findBoard(id, scopedStore(storeScope)) !== null;

async function handleGET(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  if (!known(requestStoreScope(req), id)) return notFound("unknown board");
  return Response.json({ prefs: getBoardPrefs(getStore(requestStoreScope(req)), id) });
}

async function handlePUT(req: Request, ctx: Ctx) {
  const denied = rejectForeignCaller(req);
  if (denied) return denied;
  const id = safeDecode((await ctx.params).id);
  if (!known(requestStoreScope(req), id)) return notFound("unknown board");
  const parsed = PutPrefsSchema.safeParse(await readJson(req));
  if (!parsed.success) return badInput(parsed.error.issues);
  const seed = parsed.data.seed ?? (parsed.data.sort === "random" ? 1 + Math.floor(Math.random() * 0xfffffffe) : 0);
  return Response.json({ prefs: setBoardPrefs(getStore(requestStoreScope(req)), id, { sort: parsed.data.sort, seed }) });
}

const GET = guarded(handleGET);
const PUT = guarded(handlePUT);

const scopedGET = scopedRoute("/api/boards/[id]/prefs", "GET", GET);
export { scopedGET as GET };

const scopedPUT = scopedRoute("/api/boards/[id]/prefs", "PUT", PUT);
export { scopedPUT as PUT };

export const OPTIONS = scopedOptions("/api/boards/[id]/prefs");
