import { ensurePersonalOwner, getIdentityStore } from "@stash/data";
import { SYNC_PORT, canvasDbPath } from "./config";
import { startSyncServer } from "./server";

if (process.env.STASH_AUTH_MODE !== "open") throw new Error("authenticated canvas sync waits for wave 4 slice 4");
const scope=ensurePersonalOwner(getIdentityStore());
const handle = await startSyncServer({ scope, port: SYNC_PORT, dbPath: canvasDbPath() });
console.log(`stash sync listening on ws://127.0.0.1:${handle.port}`);
