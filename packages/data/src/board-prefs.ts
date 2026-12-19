import { BoardPrefsSchema, type BoardPrefs } from "@stash/schema";
import type { Store } from "./store";
import { nowIso } from "./util";

export function getBoardPrefs(store: Store, boardId: string): BoardPrefs {
  const r = store.prepare("SELECT sort, seed FROM board_prefs WHERE workspace_id = :workspace AND user_id = :actor AND board_id = ?").get(boardId) as { sort: string; seed: number } | undefined;
  const parsed = r && BoardPrefsSchema.safeParse({ boardId, sort: r.sort, seed: Number(r.seed) });
  return parsed?.success ? parsed.data : { boardId, sort: "custom", seed: 0 };
}

export function setBoardPrefs(store: Store, boardId: string, prefs: Omit<BoardPrefs, "boardId"> & { boardId?: string }): BoardPrefs {
  store.assertBoardReference(boardId);
  const next = BoardPrefsSchema.parse({ ...prefs, boardId });
  store.prepare("INSERT INTO board_prefs (workspace_id, user_id, board_id, sort, seed, updated_at) VALUES (:workspace, :actor, ?,?,?,?) ON CONFLICT(workspace_id, user_id, board_id) DO UPDATE SET sort = excluded.sort, seed = excluded.seed, updated_at = excluded.updated_at")
    .run(boardId, next.sort, next.seed, nowIso());
  return next;
}

export function seededShuffle<T>(list: readonly T[], seed: number): T[] {
  let a = seed >>> 0 || 0x9e3779b9;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
