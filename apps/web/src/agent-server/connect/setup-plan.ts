/** Workspace setup eligibility and synchronous approval evidence digest. */
import { ensurePersonalOwner, getIdentityStore, Library, type Store } from "@stash/data";
import { isLoopbackHost, openPlaceProblem, type StoreScope } from "@stash/schema";
import type { SetupPlan } from "@/contracts/workspace-setup";
import { canonical, ConnectError, sha256 } from "./shared";

export const SETUP_DESTINATION = "Personal workspace";
export const setupEnabled = () => process.env.STASH_AUTH_MODE === "open" && process.env.STASH_ENABLE_BYOA === "1";

export function loopbackCaller(req: Request): boolean {
  let hostname: string;
  try { hostname = new URL(req.url).hostname; } catch { return false; }
  return isLoopbackHost(hostname) && openPlaceProblem({}, { headers: req.headers, method: req.method }, "host") === null;
}

export function personalScope(): StoreScope {
  const { workspaceId, userId } = ensurePersonalOwner(getIdentityStore());
  return { workspaceId, userId };
}

export const sameScope = (a: StoreScope, b: StoreScope) => a.workspaceId === b.workspaceId && a.userId === b.userId;

export function setupEvidence(store: Store, scope: StoreScope, plan: SetupPlan): { titles: string[]; digest: string } {
  const changed = () => new ConnectError(409, "The library changed. Check your picks and preview again.");
  let library: Library;
  try { library = Library.load(); } catch { throw changed(); }
  const items = new Map<string, string>(), titles: string[] = [];
  const saves: ({ id: string; boardId: string; itemId: string; part: string | null } | null)[] = [];
  for (const pick of plan.picks) {
    let source;
    try { source = library.item(pick.itemId); } catch { throw changed(); }
    const item = source ?? store.getItem(pick.itemId);
    if (!item) throw new ConnectError(404, "A selected item is no longer in the library. Update the selection and preview again.");
    if (pick.part !== null && !item.canvas.parts.includes(pick.part)) throw new ConnectError(409, "A selected part is no longer available. Update the selection and preview again.");
    if (pick.sourceSaveId === undefined) saves.push(null);
    else {
      const save = store.getSave(pick.sourceSaveId);
      if (!save || save.itemId !== pick.itemId || save.part !== pick.part || !store.getBoard(save.boardId)) {
        throw new ConnectError(409, "A selected save changed. Update the selection and preview again.");
      }
      saves.push({ id: save.id, boardId: save.boardId, itemId: save.itemId, part: save.part });
    }
    if (!items.has(item.id)) items.set(item.id, sha256(canonical(item)));
    titles.push(item.title);
  }
  const digest = sha256(canonical({
    v: 1, scope: { workspaceId: scope.workspaceId, userId: scope.userId },
    plan: { agentName: plan.agentName, client: plan.client, boardTitle: plan.boardTitle, canvasTitle: plan.canvasTitle, picks: plan.picks },
    saves, items: [...items.entries()],
  }));
  return { titles, digest };
}
