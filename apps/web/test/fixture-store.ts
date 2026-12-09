import { ensurePersonalOwner, getIdentityStore, getStore, openIdentityStore, Store } from "@stash/data";
export const fixtureScope = () => ensurePersonalOwner(getIdentityStore());
export const sharedFixtureStore = () => getStore(fixtureScope());
export function fixtureStore(path = ":memory:") {
  const identity = openIdentityStore(path);
  return new Store(ensurePersonalOwner(identity),identity.db);
}
