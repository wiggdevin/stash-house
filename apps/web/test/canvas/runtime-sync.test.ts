// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { chooseCanvasSyncUrl } from "@/canvas/sync-address";
import { runtimeCanvasSyncPolicy } from "@/lib/auth/config";
import RootLayout from "@/app/layout";
import { renderToStaticMarkup } from "react-dom/server";

const local="ws://127.0.0.1:5695",remoteOrigin="https://team-host.example:5696",remoteSync="team-host.example:5697";
function configure(){
  for(const [key,value] of Object.entries({
    STASH_AUTH_MODE:"open",STASH_WEB_PORT:"5694",STASH_OPEN_REMOTE_ORIGIN:remoteOrigin,
    STASH_OPEN_REMOTE_SYNC_HOST:remoteSync,STASH_SYNC_ORIGINS:"http://127.0.0.1:5694,http://localhost:5694,http://127.0.0.1:5794"
  }))vi.stubEnv(key,value);
}
afterEach(()=>vi.unstubAllEnvs());
it("selects the existing local sync URL only for exact configured loopback page origins",()=>{
  configure();
  const config=JSON.stringify(runtimeCanvasSyncPolicy());
  for(const origin of ["http://127.0.0.1:5694","http://localhost:5694","http://127.0.0.1:5794"])
    expect(chooseCanvasSyncUrl(origin,config,local)).toBe(local);
});
it("selects the configured remote WSS URL at runtime only on the exact remote origin",()=>{
  configure();
  expect(chooseCanvasSyncUrl(remoteOrigin,JSON.stringify(runtimeCanvasSyncPolicy()),local)).toBe("wss://"+remoteSync);
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST","different-host.example:5700");
  expect(chooseCanvasSyncUrl(remoteOrigin,JSON.stringify(runtimeCanvasSyncPolicy()),local)).toBe("wss://different-host.example:5700");
});
it("fails closed for unknown origins or missing/invalid remote sync selection",()=>{
  configure();
  const config=JSON.stringify(runtimeCanvasSyncPolicy());
  for(const origin of ["https://other.example","http://127.0.0.1:1234","http://team-host.example:5696","https://team-host.example:443","null"])
    expect(chooseCanvasSyncUrl(origin,config,local)).toBeNull();
  expect(chooseCanvasSyncUrl(remoteOrigin,"malformed",local)).toBeNull();
  vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",undefined);
  expect(chooseCanvasSyncUrl(remoteOrigin,JSON.stringify(runtimeCanvasSyncPolicy()),local)).toBeNull();
});
it("unset settings omit the page attribute and retain the original public build URL including previews",async()=>{
  vi.stubEnv("STASH_AUTH_MODE","open");
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN",undefined);vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST",undefined);
  expect(runtimeCanvasSyncPolicy()).toBeUndefined();
  const html=renderToStaticMarkup(await RootLayout({children:null,modal:null}));
  expect(html).not.toContain("data-stash-canvas-sync");
  for(const existing of [local,"ws://127.0.0.1:5331","wss://fixture.example"])
    expect(chooseCanvasSyncUrl("https://any.example",null,existing)).toBe(existing);
});
it("the page receives the policy from the server rather than a baked remote address",async()=>{
  configure();
  const html=renderToStaticMarkup(await RootLayout({children:null,modal:null}));
  expect(html).toContain("data-stash-canvas-sync");
  expect(html).toContain(remoteOrigin);
  expect(html).toContain(remoteSync);
});
