/** One mapping from make/export failures to HTTP answers for the makes routes. Unknown errors rethrow (500). */
import { privateRequestOrigin, readAuthConfig } from "@/lib/auth/config";
import { MakeRevConflict } from "@stash/data";
import { ExportBusyError, ExportLimitError, ExportUnavailableError } from "@stash/maker/export";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { MakeExportError } from "./make-export";
import { MakeSaveError } from "./make-save";
import { SnapshotLimitError } from "@/maker/motion/server/snapshots";

export function makeErrorResponse(e: unknown): Response {
  const json = (error: string, status: number) => Response.json({ error }, { status });
  if (e instanceof ExportUnavailableError) return json(`export unavailable: ${e.message}`, 503);
  if (e instanceof ExportBusyError || e instanceof SnapshotLimitError) return json(e.message, 429);
  if (e instanceof ExportLimitError) return json(e.message, /longer than/.test(e.message) ? 504 : 400);
  if (e instanceof MakeExportError || e instanceof MakeSaveError) return json(e.message, e.status);
  if (e instanceof MakeRevConflict) return json(e.message, 409);
  if (e instanceof CanvasPeerError) return json(`canvas unavailable: ${e.message}`, 503);
  throw e;
}

/** Private renderer origin; remote clients cannot select Chromium's internal destination. */
export function ownOrigin(req: Request): string {
  if (readAuthConfig().mode === "google") return new URL(req.url).origin;
  return privateRequestOrigin(req);
}
