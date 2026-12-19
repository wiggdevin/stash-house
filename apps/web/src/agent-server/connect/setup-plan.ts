import { ensurePersonalOwner, getIdentityStore, Library, type Store } from "@stash/data";
import { isLoopbackHost, openPlaceProblem, type StoreScope } from "@stash/schema";
import type { SetupPlan } from "@/contracts/workspace-setup";
import { requestStoreScope } from "@/lib/auth/context";
import { canonical, ConnectError, sha256 } from "./shared";

export const SETUP_DESTINATION = "Personal workspace";
export const setupEnabled = () => process.env.STASH_AUTH_MODE === "open" && process.env.STASH_ENABLE_BYOA === "1";
export const loopbackCaller = (req: Request) => { try { return isLoopbackHost(new URL(req.url).hostname) && openPlaceProblem({}, { headers: req.headers, method: req.method }, "host") === null; } catch { return false; } };
export const personalScope = (): StoreScope => { const { workspaceId, userId } = ensurePersonalOwner(getIdentityStore()); return { workspaceId, userId }; };
export const sameScope = (a: StoreScope, b: StoreScope) => a.workspaceId === b.workspaceId && a.userId === b.userId;

export function requireOwnerScope(req: Request, personal = false, forbidden = "Forbidden"): StoreScope {
  let scope;
  try { scope = requestStoreScope(req); } catch { throw new ConnectError(403, forbidden); }
  const own = { workspaceId: scope.workspaceId, userId: scope.userId };
  if (scope.role !== "owner" || (personal && !sameScope(own, personalScope()))) throw new ConnectError(403, forbidden);
  return own;
}

export function setupEvidence(store: Store, scope: StoreScope, plan: SetupPlan): { titles: string[]; digest: string } {
  const changed = () => new ConnectError(409, "The library changed. Check your picks and preview again.");
  let library: Library;
  try { library = Library.load(); } catch { throw changed(); }
  const items = new Map<string, string>(), titles: string[] = [], saves: ({ id: string; boardId: string; itemId: string; part: string | null } | null)[] = [];
  for (const pick of plan.picks) {
    let source;
    try { source = library.item(pick.itemId); } catch { throw changed(); }
    const item = source ?? store.getItem(pick.itemId);
    if (!item) throw new ConnectError(404, "A selected item is no longer in the library. Update the selection and preview again.");
    if (pick.part !== null && !item.canvas.parts.includes(pick.part)) throw new ConnectError(409, "A selected part is no longer available. Update the selection and preview again.");
    if (pick.sourceSaveId === undefined) saves.push(null);
    else {
      const save = store.getSave(pick.sourceSaveId);
      if (!save || save.itemId !== pick.itemId || save.part !== pick.part || !store.getBoard(save.boardId)) throw new ConnectError(409, "A selected save changed. Update the selection and preview again.");
      saves.push({ id: save.id, boardId: save.boardId, itemId: save.itemId, part: save.part });
    }
    if (!items.has(item.id)) items.set(item.id, sha256(canonical(item)));
    titles.push(item.title);
  }
  const { agentName, client, boardTitle, canvasTitle, picks } = plan;
  return {
    titles,
    digest: sha256(canonical({ v: 1, scope: { workspaceId: scope.workspaceId, userId: scope.userId }, plan: { agentName, client, boardTitle, canvasTitle, picks }, saves, items: [...items.entries()] })),
  };
}
