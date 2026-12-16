/**
 * One owner-approved workspace setup (#14): a new user board, a registered blank canvas and the exact approved picks
 * as saves, committed with a receipt in one store transaction. The receipt sits in a TEMP table on the store's
 * connection (Store.prepareSetupReceipts), so the same request replays its stored result until it expires and a
 * restart forgets it. The service chooses every id. Originals are never edited, moved or deleted.
 */
import { createHash } from "node:crypto";
import { generateKeyBetween } from "fractional-indexing";
import { z } from "zod";
import { CreateBoardInputSchema } from "@stash/schema";
import { isStoreAccessError, type Store } from "./store";

export class WorkspaceSetupError extends Error {
  constructor(readonly status: 400 | 403 | 409 | 410, message: string) {
    super(message);
  }
}

/** A receipt, like the approval it records, lasts at most this long. */
export const SETUP_RECEIPT_MAX_MS = 15 * 60_000;
const SETUP_PICKS_MAX = 500;

const SetupInputSchema = z.strictObject({
  requestId: z.string().regex(/^[0-9a-f]{32}$/),
  approvalDigest: z.string().regex(/^[0-9a-f]{64}$/),
  expires: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  boardTitle: CreateBoardInputSchema.shape.title,
  canvasTitle: z.string().trim().min(1).max(200),
  picks: z.array(z.strictObject({
    itemId: z.string().min(1).max(200),
    part: z.string().min(1).max(100).nullable(),
    sourceSaveId: z.string().min(1).max(200).optional(),
  })).min(1).max(SETUP_PICKS_MAX).refine(
    (rows) => new Set(rows.map((row) => JSON.stringify([row.itemId, row.part]))).size === rows.length,
    "select each whole item or part once",
  ),
});

type WorkspaceSetupInput = z.infer<typeof SetupInputSchema>;

const EXPIRED = "this setup approval has expired";

function assertSetupOwner(store: Store): void {
  try {
    store.assertOwner();
  } catch (e) {
    if (isStoreAccessError(e)) throw new WorkspaceSetupError(403, "only the workspace owner can set up a workspace");
    throw e;
  }
}

function assertLive(expires: number): number {
  const now = Date.now();
  if (now >= expires) throw new WorkspaceSetupError(410, EXPIRED);
  return now;
}

/** Binds a receipt to the exact workspace, user, request and ordered inputs, including the approval digest. */
function inputDigest(store: Store, input: WorkspaceSetupInput): string {
  return createHash("sha256").update(JSON.stringify([
    store.scope.workspaceId, store.scope.userId, input.requestId, input.approvalDigest, input.expires,
    input.boardTitle, input.canvasTitle, input.picks.map((p) => [p.itemId, p.part, p.sourceSaveId ?? null]),
  ])).digest("hex");
}

/**
 * Commits an approved setup once, or replays its stored result. `guard("access")` runs before any use (replays
 * included) and again before commit; `guard("picks")` runs once, before the first write, to recheck the picks and
 * their sources against current content. A guard that throws rolls everything back and its error passes through.
 */
export function commitWorkspaceSetup(store: Store, rawInput: {
  requestId: string; approvalDigest: string; expires: number;
  boardTitle: string; canvasTitle: string;
  picks: readonly { itemId: string; part: string | null; sourceSaveId?: string }[];
}, guard: (phase: "access" | "picks") => void): {
  requestId: string; boardId: string; canvasId: string; added: number; existing: number;
} {
  assertSetupOwner(store);
  const parsed = SetupInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new WorkspaceSetupError(400, parsed.error.issues[0]?.message ?? "invalid setup");
  const input = parsed.data;
  if (input.expires > Date.now() + SETUP_RECEIPT_MAX_MS) throw new WorkspaceSetupError(400, "a setup approval lasts at most 15 minutes");
  assertLive(input.expires);
  const digest = inputDigest(store, input);
  const finish = (boardId: string, canvasId: string, added: number, existing: number) => {
    guard("access");
    assertLive(input.expires);
    return { requestId: input.requestId, boardId, canvasId, added, existing };
  };

  return store.transaction(() => {
    assertSetupOwner(store);
    store.prepareSetupReceipts(assertLive(input.expires));
    guard("access");
    const receipt = store.prepare(
      "SELECT user_id, input_digest, board_id, canvas_id, added, existing FROM temp.workspace_setup_receipts WHERE workspace_id=:workspace AND request_id=?",
    ).get(input.requestId);
    if (receipt) {
      if (receipt.user_id !== store.scope.userId || receipt.input_digest !== digest)
        throw new WorkspaceSetupError(409, "this request was approved for a different setup");
      const boardId = String(receipt.board_id), canvasId = String(receipt.canvas_id);
      const canvas = store.prepare("SELECT 1 FROM canvases WHERE workspace_id=:workspace AND id=? AND deleted_at IS NULL").get(canvasId);
      if (!store.getBoard(boardId) || !canvas)
        throw new WorkspaceSetupError(409, "the board or canvas from this setup was removed; it is not created again");
      return finish(boardId, canvasId, Number(receipt.added), Number(receipt.existing));
    }

    guard("picks");
    const board = store.createBoard({ title: input.boardTitle });
    const canvasId = crypto.randomUUID();
    if (store.prepare("SELECT 1 FROM canvases WHERE workspace_id=:workspace AND id=?").get(canvasId))
      throw new WorkspaceSetupError(409, "the new canvas id is taken; approve the setup again");
    store.registerCanvas(canvasId, input.canvasTitle);

    for (const pick of input.picks) store.assertItemReference(pick.itemId);
    const insert = store.prepare(
      "INSERT INTO saves (workspace_id, created_by, id, board_id, item_id, part, ord, note, saved_at) VALUES (:workspace, :actor, ?,?,?,?,?,NULL,?)",
    );
    const now = new Date().toISOString();
    // The target is brand new and picks are unique. A skipped row would mean a partial setup.
    let prev: string | null = null;
    for (const pick of input.picks) {
      const ord = generateKeyBetween(prev, null);
      const id = "s_" + crypto.randomUUID().replaceAll("-", "");
      const { changes } = insert.run(id, board.id, pick.itemId, pick.part, ord, now);
      if (Number(changes) !== 1) throw new WorkspaceSetupError(409, "a pick could not be saved");
      prev = ord;
    }
    const saved = store.listSaves(board.id);
    if (saved.length !== input.picks.length || saved.some((row, i) => {
      const pick = input.picks[i]!;
      return row.itemId !== pick.itemId || row.part !== pick.part;
    })) throw new WorkspaceSetupError(409, "the board does not match the approved picks");

    const added = saved.length, existing = 0;
    const receiptWrite = store.prepare(
      "INSERT INTO temp.workspace_setup_receipts (workspace_id, user_id, request_id, input_digest, expires, board_id, canvas_id, added, existing) VALUES (:workspace, :actor, ?,?,?,?,?,?,?)",
    ).run(input.requestId, digest, input.expires, board.id, canvasId, added, existing);
    if (Number(receiptWrite.changes) !== 1) throw new WorkspaceSetupError(409, "the setup receipt could not be recorded");
    return finish(board.id, canvasId, added, existing);
  });
}
