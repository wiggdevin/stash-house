import { z } from "zod";
import { BoardSortSchema, MADE_BOARD_ID } from "@stash/schema";
import { getBoardPrefs, setBoardPrefs, type Store } from "@stash/data";
import { apiRoute, notFound, parseJson, safeDecode, scopedOptions, storeOf } from "@/lib/api-kit";
import { findBoard } from "@/library/server/catalog";

const path = "/api/boards/[id]/prefs";
type Ctx = { params: Promise<{ id: string }> };
const PutPrefsSchema = z.strictObject({ sort: BoardSortSchema, seed: z.number().int().nonnegative().max(0xffffffff).optional() });
const known = (store: Store, id: string) => id === MADE_BOARD_ID || findBoard(id, store) !== null;

export const GET = apiRoute(path, "GET", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  return known(store, id) ? Response.json({ prefs: getBoardPrefs(store, id) }) : notFound("unknown board");
});
export const PUT = apiRoute(path, "PUT", async (req, ctx: Ctx) => {
  const id = safeDecode((await ctx.params).id), store = storeOf(req);
  if (!known(store, id)) return notFound("unknown board");
  const body = await parseJson(req, PutPrefsSchema);
  if (!body.ok) return body.res;
  const seed = body.data.seed ?? (body.data.sort === "random" ? 1 + Math.floor(Math.random() * 0xfffffffe) : 0);
  return Response.json({ prefs: setBoardPrefs(store, id, { sort: body.data.sort, seed }) });
});
export const OPTIONS = scopedOptions(path);
