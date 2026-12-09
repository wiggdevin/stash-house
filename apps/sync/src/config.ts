import { join } from "node:path";
import { assertOutsideDataHome, repoRoot } from "@stash/data/config";

/** Ports: web 5330, sync 5331 (Morphic uses 5317/8787/8788). */
export const SYNC_PORT = Number(process.env.STASH_SYNC_PORT ?? 5331);
/** Canvas doc state (Y updates) lives here, separate from the user store. */
export function canvasDbPath(): string {
  return assertOutsideDataHome(process.env.STASH_CANVAS_DB ?? join(repoRoot(), "data", "canvas.db"), "STASH_CANVAS_DB");
}
