// @vitest-environment node
import { expect, it } from "vitest";
import { getIdentityStore, getStore, ensurePersonalOwner } from "@stash/data";
import { POST } from "@/app/api/canvases/[canvasId]/sync-grant/route";

it("requires a same-origin request and a registered canvas and returns a private grant", async () => {
  const store=getStore(ensurePersonalOwner(getIdentityStore()));
  store.registerCanvas("grant","Grant");
  const request=(origin:string)=>new Request("http://127.0.0.1:5540/api/canvases/grant/sync-grant",{method:"POST",headers:{host:"127.0.0.1:5540",origin}});
  const grant=await POST(request("http://127.0.0.1:5540"),{params:Promise.resolve({canvasId:"grant"})});
  expect(grant.status).toBe(200);
  expect(grant.headers.get("cache-control")).toBe("no-store");
  const data=await grant.json();
  expect(data.documentName).toBe("workspace:personal:project:grant");
  expect(typeof data.token).toBe("string");
  expect((await POST(request("https://other.invalid"),{params:Promise.resolve({canvasId:"grant"})})).status).toBe(403);
  expect((await POST(request("http://127.0.0.1:5540"),{params:Promise.resolve({canvasId:"missing"})})).status).toBe(404);
});

it("Google grant independently requires live session, workspace membership, origin and registry",async()=>{
  const {vi}=await import("vitest"),{createHash}=await import("node:crypto");
  const {randomAuthToken}=await import("@stash/data");
  const origin="https://grant.fixture.test",db=getIdentityStore().db,now=Date.now();
  for(const [key,value] of Object.entries({STASH_WEB_PORT:"5540", STASH_SYNC_URL:"ws://127.0.0.1:5541", STASH_AUTH_MODE:"google",STASH_PUBLIC_ORIGIN:origin,STASH_OWNER_EMAIL:"owner@example.test",STASH_GOOGLE_CLIENT_ID:"synthetic",STASH_GOOGLE_CLIENT_SECRET:"synthetic"}))vi.stubEnv(key,value);
  try{
    const token=randomAuthToken();
    db.prepare("INSERT INTO users(id,created_at) VALUES ('grant-user',?)").run(now);
    db.prepare("INSERT INTO workspaces VALUES ('grant-workspace','Grant',?)").run(now);
    db.prepare("INSERT INTO workspace_members VALUES ('grant-workspace','grant-user','owner','active',?,?)").run(now,now);
    db.prepare("INSERT INTO sessions VALUES ('grant-session','grant-user','grant@example.test',?,?,?,?,NULL)").run(createHash("sha256").update(token).digest("hex"),now,now,now+600000);
    getStore({workspaceId:"grant-workspace",userId:"grant-user"}).registerCanvas("one","One");
    const call=(workspace:string,id:string,pageOrigin:string,session:boolean)=>POST(new Request(origin+"/api/canvases/"+id+"/sync-grant",{
      method:"POST",headers:{host:new URL(origin).host,origin:pageOrigin,"x-stash-workspace":workspace,...(session?{cookie:"__Host-stash_session="+token}:{})},
    }),{params:Promise.resolve({canvasId:id})});
    expect((await call("grant-workspace","one",origin,false)).status).toBe(401);
    expect((await call("personal","one",origin,true)).status).toBe(403);
    expect((await call("grant-workspace","one","https://wrong.test",true)).status).toBe(403);
    expect((await call("grant-workspace","missing",origin,true)).status).toBe(404);
    const good=await call("grant-workspace","one",origin,true);
    expect(good.status).toBe(200);expect(good.headers.get("cache-control")).toContain("no-store");
    const grant=await good.json();
    expect(grant.documentName).toBe("workspace:grant-workspace:project:one");
    expect(db.prepare("SELECT token_hash FROM sync_grants WHERE user_id='grant-user'").get()?.token_hash).toBe(createHash("sha256").update(grant.token).digest("hex"));
  }finally{vi.unstubAllEnvs();}
});
