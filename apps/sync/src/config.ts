import { join } from "node:path";
import { assertOutsideDataHome, repoRoot } from "@stash/data/config";

export const SYNC_PORT = Number(process.env.STASH_SYNC_PORT ?? 5331);
export const canvasDbPath = () => assertOutsideDataHome(process.env.STASH_CANVAS_DB ?? join(repoRoot(), "data", "canvas.db"), "STASH_CANVAS_DB");
