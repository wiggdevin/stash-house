import { MakeRevConflict } from "@stash/data";
import { ExportBusyError, ExportLimitError, ExportUnavailableError } from "@stash/maker/export";
import { CanvasPeerError } from "@/agent-server/canvas-peer";
import { privateRequestOrigin, readAuthConfig } from "@/lib/auth/config";
import { SnapshotLimitError } from "@/maker/motion/server/snapshots";
import { MakeExportError } from "./make-export";
import { MakeSaveError } from "./make-save";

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

export const ownOrigin = (req: Request): string => (readAuthConfig().mode === "google" ? new URL(req.url).origin : privateRequestOrigin(req));
