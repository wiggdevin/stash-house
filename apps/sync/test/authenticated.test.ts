import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { CANVAS_UPDATE_SCHEMA, ensurePersonalOwner, mintSyncGrant, openIdentityStore, Store } from "@stash/data";
import { canvasDocName, createCanvasDoc } from "@stash/doc";
import { startTestSync } from "./fixture";

const cleanups: (()=>unknown)[] = [];
afterEach(async () => { while(cleanups.length) await cleanups.pop()!(); });
async function waitFor(ok:()=>boolean) {
  const until = Date.now()+3000;
  while(!ok()) {
    if(Date.now()>until) throw new Error("sync did not settle");
    await new Promise(r=>setTimeout(r,20));
  }
}

it("registered canvas admits its real grant, persists acknowledged edits, and refuses a grant after revocation", async () => {
  const identity = openIdentityStore(":memory:");
  cleanups.push(()=>identity.db.close());
  const scope = ensurePersonalOwner(identity);
  new Store(scope,identity.db).registerCanvas("one","One");
  const grant = mintSyncGrant(identity,{...scope,sessionId:null,canvasId:"one",purpose:"browser",jobId:null},"open")!;
  const dir=mkdtempSync(join(process.env.STASH_CANVAS_DB!, "..", "auth-sync-"));
  const canvas = new DatabaseSync(join(dir,"canvas.db")); canvas.exec(CANVAS_UPDATE_SCHEMA); canvas.close();
  const server = await startTestSync({identity,mode:"open",dbPath:join(dir,"canvas.db")});
  cleanups.push(()=>server.stop());
  const doc=createCanvasDoc();
  const provider = new HocuspocusProvider({url:`ws://127.0.0.1:${server.port}`,name:canvasDocName("personal","one"),token:grant.token,document:doc});
  cleanups.push(()=>{provider.destroy();doc.destroy();});
  await waitFor(()=>provider.isSynced);
  doc.getMap("meta").set("title","First edit");
  await waitFor(()=>!provider.hasUnsyncedChanges);
  expect(server.db.prepare("SELECT COUNT(*) AS n FROM doc_updates WHERE workspace_id='personal' AND canvas_id='one'").get()?.n).toBeGreaterThan(0);
  identity.db.prepare("UPDATE sync_grants SET revoked_at=1").run();
  await waitFor(()=>!server.hocuspocus.documents.get(canvasDocName("personal","one"))?.getConnectionsCount());
},40000);
