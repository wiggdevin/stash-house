import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { CreateBoardInputSchema } from "@stash/schema";
import { isStoreAccessError, type Store } from "./store";
import { noteArrivals } from "./order-history";
import { nowIso, sha256, uid } from "./util";

export class WorkspaceSetupError extends Error { constructor(readonly status: 400 | 403 | 409 | 410, message: string) { super(message); } }
const SETUP_RECEIPT_MAX_MS = 15 * 60_000;
const SetupInputSchema = z.strictObject({
  requestId: z.string().regex(/^[0-9a-f]{32}$/), approvalDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), boardTitle: CreateBoardInputSchema.shape.title, canvasTitle: z.string().trim().min(1).max(200),
  picks: z.array(z.strictObject({ itemId: z.string().min(1).max(200), part: z.string().min(1).max(100).nullable(), sourceSaveId: z.string().min(1).max(200).optional() }))
    .min(1).max(500).refine((rows) => new Set(rows.map((r) => JSON.stringify([r.itemId, r.part]))).size === rows.length, "select each whole item or part once"),
});
function assertSetupOwner(store: Store): void {
  try { store.assertOwner(); } catch (e) { if (isStoreAccessError(e)) throw new WorkspaceSetupError(403, "only the workspace owner can set up a workspace"); throw e; }
}
const assertLive = (expires: number) => { const now = Date.now(); if (now >= expires) throw new WorkspaceSetupError(410, "this setup approval has expired"); return now; };

export function commitWorkspaceSetup(store: Store, rawInput: { requestId: string; approvalDigest: string; expires: number; boardTitle: string; canvasTitle: string; picks: readonly { itemId: string; part: string | null; sourceSaveId?: string }[] }, guard: (phase: "access" | "picks") => void): { requestId: string; boardId: string; canvasId: string; added: number; existing: number } {
  assertSetupOwner(store);
  const parsed = SetupInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new WorkspaceSetupError(400, parsed.error.issues[0]?.message ?? "invalid setup");
  const input = parsed.data;
  if (input.expires > Date.now() + SETUP_RECEIPT_MAX_MS) throw new WorkspaceSetupError(400, "a setup approval lasts at most 15 minutes");
  assertLive(input.expires);
  const digest = sha256(JSON.stringify([store.scope.workspaceId, store.scope.userId, input.requestId, input.approvalDigest, input.expires, input.boardTitle, input.canvasTitle, input.picks.map((p) => [p.itemId, p.part, p.sourceSaveId ?? null])]));
  const finish = (boardId: string, canvasId: string, added: number, existing: number) => { guard("access"); assertLive(input.expires); return { requestId: input.requestId, boardId, canvasId, added, existing }; };
  return store.transaction(() => {
    assertSetupOwner(store); store.prepareSetupReceipts(assertLive(input.expires)); guard("access");
    const receipt = store.prepare("SELECT user_id, input_digest, board_id, canvas_id, added, existing FROM temp.workspace_setup_receipts WHERE workspace_id=:workspace AND request_id=?").get(input.requestId);
    if (receipt) {
      if (receipt.user_id !== store.scope.userId || receipt.input_digest !== digest) throw new WorkspaceSetupError(409, "this request was approved for a different setup");
      const boardId = String(receipt.board_id), canvasId = String(receipt.canvas_id);
      if (!store.getBoard(boardId) || !store.prepare("SELECT 1 FROM canvases WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL").get(canvasId))
        throw new WorkspaceSetupError(409, "the board or canvas from this setup was removed; it is not created again");
      return finish(boardId, canvasId, Number(receipt.added), Number(receipt.existing));
    }
    guard("picks");
    const board = store.createBoard({ title: input.boardTitle }), canvasId = crypto.randomUUID();
    if (store.prepare("SELECT 1 FROM canvases WHERE workspace_id=:workspace AND id=?").get(canvasId)) throw new WorkspaceSetupError(409, "the new canvas id is taken; approve the setup again");
    store.registerCanvas(canvasId, input.canvasTitle);
    for (const pick of input.picks) store.assertItemReference(pick.itemId);
    const insert = store.prepare("INSERT INTO saves (workspace_id,created_by,id,board_id,item_id,part,ord,note,saved_at) VALUES (:workspace,:actor,?,?,?,?,?,NULL,?)"), now = nowIso();
    let prev: string | null = null;
    const arrived: string[] = [];
    for (const pick of input.picks) {
      const ord = generateKeyBetween(prev, null), id = uid("s");
      if (Number(insert.run(id, board.id, pick.itemId, pick.part, ord, now).changes) !== 1) throw new WorkspaceSetupError(409, "a pick could not be saved");
      prev = ord; arrived.push(id);
    }
    noteArrivals(store, "save", arrived);
    const saved = store.listSaves(board.id);
    if (saved.length !== input.picks.length || saved.some((row, i) => row.itemId !== input.picks[i]!.itemId || row.part !== input.picks[i]!.part))
      throw new WorkspaceSetupError(409, "the board does not match the approved picks");
    if (Number(store.prepare("INSERT INTO temp.workspace_setup_receipts (workspace_id,user_id,request_id,input_digest,expires,board_id,canvas_id,added,existing) VALUES (:workspace,:actor,?,?,?,?,?,?,?)").run(input.requestId, digest, input.expires, board.id, canvasId, saved.length, 0).changes) !== 1)
      throw new WorkspaceSetupError(409, "the setup receipt could not be recorded");
    return finish(board.id, canvasId, saved.length, 0);
  });
}
