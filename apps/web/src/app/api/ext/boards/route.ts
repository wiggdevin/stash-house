import { readSmartBoards } from "@stash/data";
import { CreateBoardInputSchema } from "@stash/schema";
import { z } from "zod";
import { parseJson, scopedOptions, storeOf } from "@/lib/api-kit";
import { extRoute } from "@/ext-server/guard";

export const dynamic = "force-dynamic";
const path = "/api/ext/boards";
const NewBoard = z.strictObject({ title: CreateBoardInputSchema.shape.title });
const view = (b: { id: string; title: string; parentId: string | null; itemCount: number }) => ({ id: b.id, title: b.title, parentId: b.parentId, count: b.itemCount });

export const GET = extRoute(path, "GET", "boards:read", (req) => {
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().toLowerCase().slice(0, 100);
  // Smart boards fill themselves from their rule and refuse saves, so they are not offered as save targets.
  const store = storeOf(req), smart = readSmartBoards(store);
  const boards = store.listBoards().filter((b) => !smart.has(b.id) && (!q || b.title.toLowerCase().includes(q)))
    .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).map(view);
  return Response.json({ boards });
});
export const POST = extRoute(path, "POST", "boards:create", async (req) => {
  const body = await parseJson(req, NewBoard);
  return body.ok ? Response.json({ board: view(storeOf(req).createBoard({ title: body.data.title })) }, { status: 201 }) : body.res;
});
export const OPTIONS = scopedOptions(path);
