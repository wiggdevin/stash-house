import type { SetupAction } from "@/contracts/workspace-setup";
import { isJsonRequest, readCapped } from "@/library/server/http";
import { approveSetup, cancelSetup, listSetups, previewSetup } from "./setup-grants";
import { loopbackCaller, requireOwnerScope, setupEnabled } from "./setup-plan";
import { ConnectError } from "./shared";

export const TOO_LARGE = "This request is too large. Select fewer items and preview again.";

export async function readConnectBody(req: Request): Promise<{ body: unknown } | { tooLarge: true }> {
  if (!isJsonRequest(req)) return { body: null };
  let raw: Uint8Array | null;
  try { raw = await readCapped(req, 16384); } catch { return { body: null }; }
  if (raw === null) return { tooLarge: true };
  try { return { body: JSON.parse(new TextDecoder().decode(raw)) }; } catch { return { body: null }; }
}

export function setupOwner(req: Request, owner: string, input: SetupAction): unknown {
  if (!setupEnabled()) throw new ConnectError(403, "Workspace setup is available only in the personal app");
  if (!loopbackCaller(req)) throw new ConnectError(403, "Workspace setup is available only on this computer");
  const scope = requireOwnerScope(req, true);
  return input.action === "setupPreview" ? previewSetup(owner, scope, input.plan, req.signal)
    : input.action === "setupApprove" ? approveSetup(owner, scope, input.requestId, req.signal)
    : input.action === "setupCancel" ? cancelSetup(owner, input.requestId) : listSetups(owner);
}
