import { SYNC_PORT, canvasDbPath } from "./config";
import { startSyncServer } from "./server";
const handle = await startSyncServer({ port: SYNC_PORT, dbPath: canvasDbPath() });
console.log(`stash sync listening on ws://127.0.0.1:${handle.port}`);
