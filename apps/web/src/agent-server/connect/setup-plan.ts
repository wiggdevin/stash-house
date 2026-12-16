/**
 * #14 workspace setup: who may set up, and the server-side evidence an approval binds. Everything here is synchronous
 * so the data commit can recheck it inside its own transaction (the "picks" guard).
 *
 * The digest covers the owner scope, the whole validated plan (agent label, client, both names, ordered picks), each
 * source save's identity and each item's full current content, so a same-id item whose parts or assets were replaced
 * is refused at approval and again just before the write. Evidence never leaves the server.
 */
import { createHash } from "node:crypto";
import { ensurePersonalOwner, getIdentityStore, Library, type Store } from "@stash/data";
import { isLoopbackHost, openPlaceProblem, type StoreScope } from "@stash/schema";
import type { SetupPlan } from "@/contracts/workspace-setup";
import { ConnectError } from "./broker";

export const SETUP_DESTINATION = "Personal workspace";

/** Personal open mode with BYOA on; any other configuration fails closed. */
export const setupEnabled = () => process.env.STASH_AUTH_MODE === "open" && process.env.STASH_ENABLE_BYOA === "1";

/** A direct loopback caller: not a configured remote origin, not proxied. */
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

/** JSON with object keys sorted, so the same content always hashes the same. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * Resolves every pick against the live store and library. Throws 404 for an item that is gone, 409 for a part the
 * item no longer exposes or a source save that no longer holds exactly this item and part on a user board.
 */
export function setupEvidence(store: Store, scope: StoreScope, plan: SetupPlan): { titles: string[]; digest: string } {
  // The grid caches items for the process lifetime. Each check needs a new manifest and fresh packets.
  const changed = () => new ConnectError(409, "The library changed. Check your picks and preview again.");
  let library: Library;
  try { library = Library.load(); } catch { throw changed(); }
  const items = new Map<string, string>();
  const titles: string[] = [];
  const saves: ({ id: string; boardId: string; itemId: string; part: string | null } | null)[] = [];
  for (const pick of plan.picks) {
    let source;
    try { source = library.item(pick.itemId); } catch { throw changed(); }
    const item = source ?? store.getItem(pick.itemId);
    if (!item) throw new ConnectError(404, "A selected item is no longer in the library. Update the selection and preview again.");
    if (pick.part !== null && !item.canvas.parts.includes(pick.part)) {
      throw new ConnectError(409, "A selected part is no longer available. Update the selection and preview again.");
    }
    if (pick.sourceSaveId === undefined) saves.push(null);
    else {
      const save = store.getSave(pick.sourceSaveId);
      if (!save || save.itemId !== pick.itemId || save.part !== pick.part || !store.getBoard(save.boardId)) {
        throw new ConnectError(409, "A selected save changed. Update the selection and preview again.");
      }
      saves.push({ id: save.id, boardId: save.boardId, itemId: save.itemId, part: save.part });
    }
    if (!items.has(item.id)) items.set(item.id, sha(canonical(item)));
    titles.push(item.title);
  }
  const digest = sha(canonical({
    v: 1, scope: { workspaceId: scope.workspaceId, userId: scope.userId },
    plan: { agentName: plan.agentName, client: plan.client, boardTitle: plan.boardTitle, canvasTitle: plan.canvasTitle, picks: plan.picks },
    saves, items: [...items.entries()],
  }));
  return { titles, digest };
}
