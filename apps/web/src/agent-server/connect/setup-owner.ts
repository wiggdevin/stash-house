/** Owner actions for #14 workspace setup on POST /api/agent/connect: personal open mode, loopback, browser owner cookie. */
import type { StoreScope } from "@stash/schema";
import type { SetupAction } from "@/contracts/workspace-setup";
import { requestStoreScope } from "@/lib/auth/context";
import { isJsonRequest, readCapped } from "@/library/server/http";
import { ConnectError } from "./broker";
import { approveSetup, cancelSetup, listSetups, previewSetup } from "./setup-grants";
import { loopbackCaller, personalScope, sameScope, setupEnabled } from "./setup-plan";

/** The Connect request cap, unchanged. */
export const CONNECT_BODY_MAX = 16384;
export const TOO_LARGE = "This request is too large. Select fewer items and preview again.";

/** Reads the Connect body under its cap. Oversize is told apart from bad JSON so the owner can pick fewer items. */
export async function readConnectBody(req: Request): Promise<{ body: unknown } | { tooLarge: true }> {
  if (!isJsonRequest(req)) return { body: null };
  let raw: Uint8Array | null;
  try { raw = await readCapped(req, CONNECT_BODY_MAX); } catch { return { body: null }; }
  if (raw === null) return { tooLarge: true };
  try { return { body: JSON.parse(new TextDecoder().decode(raw)) }; } catch { return { body: null }; }
}

function ownerScope(req: Request): StoreScope {
  if (!setupEnabled()) throw new ConnectError(403, "Workspace setup is available only in the personal app");
  if (!loopbackCaller(req)) throw new ConnectError(403, "Workspace setup is available only on this computer");
  let scope;
  try { scope = requestStoreScope(req); } catch { throw new ConnectError(403, "Forbidden"); }
  if (scope.role !== "owner") throw new ConnectError(403, "Forbidden");
  const own = { workspaceId: scope.workspaceId, userId: scope.userId };
  if (!sameScope(own, personalScope())) throw new ConnectError(403, "Forbidden");
  return own;
}

export function setupOwner(req: Request, owner: string, input: SetupAction): unknown {
  const scope = ownerScope(req);
  switch (input.action) {
    case "setupPreview": return previewSetup(owner, scope, input.plan, req.signal);
    case "setupApprove": return approveSetup(owner, scope, input.requestId, req.signal);
    case "setupCancel": return cancelSetup(owner, input.requestId);
    case "setupList": return listSetups(owner);
  }
}
