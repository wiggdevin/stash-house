import { ensurePersonalOwner, getIdentityStore, getStore, openIdentityStore, Store } from "@stash/data";
export function fixtureScope(...canvasIds:string[]){
  const scope=ensurePersonalOwner(getIdentityStore());
  for(const id of canvasIds)getStore(scope).registerCanvas(id,id);
  return scope;
}
export const sharedFixtureStore = () => getStore(fixtureScope());
export function fixtureStore(path = ":memory:") {
  const identity = openIdentityStore(path);
  return new Store(ensurePersonalOwner(identity),identity.db);
}
