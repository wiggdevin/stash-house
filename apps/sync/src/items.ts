/**
 * Finds the item behind a canvas layer, for the sync gate's layer binding check (packages/doc validate.ts,
 * audit 2026-12-09 #77). Library items first, then the user store; both read-only here. The library loads on the
 * first lookup (a layer was added or re-pointed), not at start-up.
 */
import { getLibrary, Store, type IdentityStore } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import type { LayerSourceItem } from "@stash/doc";

export function resolveItem(identity:IdentityStore,scope: StoreScope,itemId: string): LayerSourceItem | null {
  return (getLibrary().item(itemId) ?? new Store(scope,identity.db).getItem(itemId)) as LayerSourceItem | null;
}
