import { z } from "zod";
import { parseJson, scopedOptions } from "@/lib/api-kit";
import { allBoards } from "@/library/server/catalog";
import { ASSISTANT_BOARD_SCOPE, ASSISTANT_LIMITS, assistantRoute, takeAssistantQuota } from "@/assistant-server/guard";
import { recordAssistantBoard, returnQuota } from "@/assistant-server/ledger";
import { assistantBoard } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
const path = "/api/assistant/boards";
export const GET = assistantRoute(path, "GET", "boards:read", "list_boards", ({ store }) => {
  const all = allBoards(store);
  return Response.json({ boards: [...all.filter((b) => b.origin === "user"), ...all.filter((b) => b.origin !== "user")].slice(0, 500).map(assistantBoard), total: all.length });
});

const CreateSchema = z.strictObject({ title: z.string().trim().min(1).max(200), description: z.string().max(2000).optional() });
/** A new, empty, top-level user board, for connections approved to create boards. The ledger notes which connection made it. */
export const POST = assistantRoute(path, "POST", ASSISTANT_BOARD_SCOPE, "create_board", async ({ credential, store }, req) => {
  const parsed = await parseJson(req, CreateSchema, 8 * 1024);
  if (!parsed.ok) return parsed.res;
  const title = parsed.data.title.replace(/\s+/g, " ");
  const refused = takeAssistantQuota(store, credential, "boards", ASSISTANT_LIMITS.boardsPerDay);
  if (refused) return refused;
  let board;
  try { board = store.createBoard({ title, description: parsed.data.description?.trim() || null }); }
  catch (e) { returnQuota(store.scope, credential.id, "boards", 1); throw e; }
  if (board.createdAt) recordAssistantBoard(store.scope, board.id, board.createdAt, credential.id);
  return Response.json({ board: assistantBoard(board), href: `/b/${encodeURIComponent(board.id)}` }, { status: 201 });
});
export const OPTIONS = scopedOptions(path);
