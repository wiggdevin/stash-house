import { z } from "zod";
import { parseJson, scopedOptions } from "@/lib/api-kit";
import { allBoards } from "@/library/server/catalog";
import { ASSISTANT_BOARD_SCOPE, ASSISTANT_LIMITS, assistantRoute, quotaRefusal } from "@/assistant-server/guard";
import { recordAssistantBoard, takeQuota } from "@/assistant-server/ledger";
import { assistantBoard } from "@/assistant-server/view";

export const dynamic = "force-dynamic";
const path = "/api/assistant/boards";
export const GET = assistantRoute(path, "GET", "boards:read", "list_boards", ({ store }) => {
  const all = allBoards(store);
  return Response.json({ boards: [...all.filter((b) => b.origin === "user"), ...all.filter((b) => b.origin !== "user")].slice(0, 500).map(assistantBoard), total: all.length });
});

const CreateSchema = z.strictObject({ title: z.string().trim().min(1).max(200), description: z.string().max(2000).optional() });
/**
 * A new, empty, top-level user board, for connections approved to create boards. The quota it uses, the board row and
 * the ledger's note of which connection made that row (by id and creation time) commit in one transaction, or none do.
 */
export const POST = assistantRoute(path, "POST", ASSISTANT_BOARD_SCOPE, "create_board", async ({ credential, store }, req) => {
  const parsed = await parseJson(req, CreateSchema, 8 * 1024);
  if (!parsed.ok) return parsed.res;
  const title = parsed.data.title.replace(/\s+/g, " "), now = new Date();
  const board = store.transaction(() => {
    if (!takeQuota(store, credential.id, "boards", ASSISTANT_LIMITS.boardsPerDay, 1, now)) return null;
    const made = store.createBoard({ title, description: parsed.data.description?.trim() || null });
    if (!made.createdAt) throw new Error("a new board has no creation time");
    recordAssistantBoard(store, made.id, made.createdAt, credential.id, now);
    return made;
  });
  if (!board) return quotaRefusal("boards", ASSISTANT_LIMITS.boardsPerDay, now);
  return Response.json({ board: assistantBoard(board), href: `/b/${encodeURIComponent(board.id)}` }, { status: 201 });
});
export const OPTIONS = scopedOptions(path);
