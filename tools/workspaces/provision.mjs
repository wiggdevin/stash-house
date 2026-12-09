/** Trusted local CLI. Run with pnpm --filter @stash/agent exec tsx ../../tools/workspaces/provision.mjs ... */
import { getIdentityStore, listWorkspaceMemberships, provisionWorkspace } from "../../packages/data/src/index.ts";
const [operatorId,id,name] = process.argv.slice(2);
if (!operatorId || !id || !name || !process.env.STASH_DB) {
  throw new Error("usage: provision <bound-operator-user-id> <workspace-id> <name>; set STASH_DB explicitly");
}
const store = getIdentityStore();
if (!provisionWorkspace(store,operatorId,id,name)) throw new Error("workspace provisioning refused");
console.log(JSON.stringify(listWorkspaceMemberships(store,operatorId)));
