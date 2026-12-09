import { ensurePersonalOwner, getIdentityStore, getStore, openIdentityStore, Store } from "../src/index";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { StoreScope } from "@stash/schema";
/** Test-only provisioning. Runtime repository calls never choose a workspace by default. */
export type FixtureStore = Store & { db: DatabaseSync };
export function fixtureStore(path: string = ":memory:"): FixtureStore {
  if(path!==":memory:") process.env.STASH_STORE_MEDIA=join(dirname(path),"store");
  const identity = openIdentityStore(path);
  return Object.assign(new Store(ensurePersonalOwner(identity), identity.db),{db:identity.db});
}
export function fixtureScope(): StoreScope {
  return ensurePersonalOwner(getIdentityStore());
}
export function sharedFixtureStore(): Store {
  return getStore(fixtureScope());
}
export function fixtureMember(store: FixtureStore, userId: string): Store {
  store.db.prepare("INSERT INTO users(id,created_at) VALUES (?,0)").run(userId);
  store.db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES (?,?,'member',0,0)").run(store.scope.workspaceId,userId);
  return new Store({workspaceId:store.scope.workspaceId,userId},store.db);
}
