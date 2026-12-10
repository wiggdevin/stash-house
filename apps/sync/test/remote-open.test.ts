import { afterEach, expect, it, vi } from "vitest";
import { ensurePersonalOwner, mintSyncGrant, openIdentityStore, Store } from "@stash/data";
import { canvasDocName } from "@stash/doc";
import { admitCanvas, startSyncServer } from "../src/server";
const webOrigin="https://team-host.example:5692",syncHost="team-host.example:5693";
afterEach(()=>vi.unstubAllEnvs());
it("only the exact configured browser origin and sync host admit remote grants",()=>{
  const identity=openIdentityStore(":memory:");
  try {
    const scope=ensurePersonalOwner(identity);
    new Store(scope,identity.db).registerCanvas("one","One");
    const token=mintSyncGrant(identity,{...scope,sessionId:null,canvasId:"one",purpose:"browser",jobId:null},"open")!.token;
    const name=canvasDocName(scope.workspaceId,"one");
    const admit=(host:string,origin?:string)=>admitCanvas(identity,"open",undefined,["http://127.0.0.1:5694",webOrigin],5695,name,token,new Headers({host,...(origin?{origin}:{})}));
    expect(()=>admit(syncHost,webOrigin)).toThrow(/authority refused/);
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",webOrigin);vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",syncHost);
    expect(admit(syncHost,webOrigin).identity.name).toBe(name);
    expect(()=>admit(syncHost,"https://foreign.example")).toThrow(/authority refused/);
    expect(()=>admit("foreign.example",webOrigin)).toThrow(/authority refused/);
    expect(()=>admit(syncHost)).toThrow(/authority refused/);
    expect(()=>admit("127.0.0.1:5695",webOrigin)).toThrow(/authority refused/);
    expect(admit("127.0.0.1:5695").identity.name).toBe(name);
    const evidence:Record<string,string>[]=[{"x-forwarded-proto":"https"},{"x-forwarded-for":"192.0.2.10"},{"x-forwarded-host":syncHost},{"tailscale-headers-info":"fixture"}];
    for(const provenance of evidence){
      const headers=new Headers({host:"127.0.0.1:5695",...provenance});
      expect(()=>admitCanvas(identity,"open",undefined,[],5695,name,token,headers)).toThrow(/authority refused/);
    }
    const forwarded=new Headers({host:syncHost,origin:webOrigin,"x-forwarded-proto":"https","x-forwarded-for":"192.0.2.10","x-forwarded-host":syncHost});
    expect(admitCanvas(identity,"open",undefined,[],5695,name,token,forwarded).identity.name).toBe(name);
  } finally {identity.db.close();}
});

it("admitted internal job grant stays on loopback without Origin",()=>{
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",webOrigin);vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",syncHost);
  const identity=openIdentityStore(":memory:");
  try {
    const scope=ensurePersonalOwner(identity);
    new Store(scope,identity.db).registerCanvas("one","One");
    identity.db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,'in_progress','item','one','{}','now','now')").run(scope.workspaceId,scope.userId,"job");
    const token=mintSyncGrant(identity,{...scope,sessionId:null,canvasId:"one",purpose:"job",jobId:"job"},"open")!.token;
    const name=canvasDocName(scope.workspaceId,"one");
    const admit=(host:string,origin?:string)=>admitCanvas(identity,"open",undefined,["http://127.0.0.1:5694"],5695,name,token,new Headers({host,...(origin?{origin}:{})}));
    expect(admit("127.0.0.1:5695").grant.purpose).toBe("job");
    const forwarded=new Headers({host:"127.0.0.1:5695","x-forwarded-proto":"https"});
    expect(()=>admitCanvas(identity,"open",undefined,[],5695,name,token,forwarded)).toThrow(/authority refused/);
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",undefined);vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",undefined);
    expect(()=>admitCanvas(identity,"open",undefined,[],5695,name,token,forwarded)).toThrow(/authority refused/);
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",webOrigin);vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",syncHost);
    expect(()=>admit(syncHost,webOrigin)).toThrow(/authority refused/);
    expect(()=>admit("127.0.0.1:5695","http://127.0.0.1:5694")).toThrow(/authority refused/);
  } finally {identity.db.close();}
});
it.each([
  {mode:"google" as const,origin:webOrigin,syncHost},
  {mode:"open" as const,origin:"http://team-host.example",syncHost},
  {mode:"open" as const,origin:webOrigin,syncHost:"127.0.0.1:5695"},
])("sync startup rejects invalid remote configuration",async fixture=>{
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",fixture.origin);
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",fixture.syncHost);
  await expect(startSyncServer({mode:fixture.mode,dbPath:process.env.STASH_CANVAS_DB!+"/nonexistent-preview/canvas.db",port:5695})).rejects.toThrow(/STASH_OPEN_REMOTE/);
});
