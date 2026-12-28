// A workspace of its own for one test, filled with synthetic saves whose pictures count as already analysed.
import { randomUUID } from "node:crypto";
import { buildUserItem, claimInsight, enqueueInsight, getIdentityStore, getStore, publishInsight, type PixelFeatures } from "@stash/data";
import type { StashItem, StoreScope } from "@stash/schema";
import { dhash, kmeansPalette, visualDescriptor } from "@/insights-server/vision";
import { fixtureScope } from "../fixture-store";

export const pixelsOf = (frame: Uint8Array): PixelFeatures => ({ width: 64, height: 64, palette: kmeansPalette(frame), descriptor: visualDescriptor(frame), dhash: dhash(frame) });
export const db = () => getIdentityStore().db;

export function analysed(scopeId: string, itemId: string, pixels: PixelFeatures): void {
  enqueueInsight(db(), scopeId, itemId, "k", 1);
  const lease = claimInsight(db(), 60_000, { scopes: [scopeId] })!;
  if (lease.itemId !== itemId || !publishInsight(db(), lease, { status: "ready", pixels })) throw new Error("the fixture row was not published");
}

export function newWorkspace(): StoreScope {
  const { userId } = fixtureScope(), workspaceId = `w-${randomUUID()}`, now = Date.now();
  db().prepare("INSERT INTO workspaces(id,name,created_at) VALUES (?,?,?)").run(workspaceId, "Fixture", now);
  db().prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'owner',?,?)").run(workspaceId, userId, now, now);
  return { workspaceId, userId };
}

/** Someone else in the same workspace. */
export function teammate(scope: StoreScope): StoreScope {
  const userId = `u-${randomUUID()}`, now = Date.now();
  db().prepare("INSERT INTO users(id,created_at) VALUES (?,?)").run(userId, now);
  db().prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'member',?,?)").run(scope.workspaceId, userId, now, now);
  return { workspaceId: scope.workspaceId, userId };
}

/** One saved item. `boards` may be empty; `pixels` null leaves it waiting for analysis. */
export function keep(scope: StoreScope, title: string, pixels: PixelFeatures | null, boards: string[] = [], change: (item: StashItem) => StashItem = (i) => i): string {
  const store = getStore(scope), item = store.putItem(change(buildUserItem({ kind: "link", title, payload: { url: "https://saved.test/page" } } as never)));
  for (const b of boards) store.addSaves(b, [item.id]);
  if (pixels) analysed(scope.workspaceId, item.id, pixels);
  return item.id;
}
