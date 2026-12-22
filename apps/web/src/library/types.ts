import { MADE_BOARD_ID, type Board } from "@stash/schema";
export type BoardCard = Board & { coverUrl: string | null };

/** A board may belong to the user without taking saves. */
export function acceptsSaves(board: Board & { writable?: boolean }) {
  return board.writable !== false && board.kind !== "smart" && board.origin === "user" && board.id !== MADE_BOARD_ID;
}
