import {act,cleanup,renderHook} from "@testing-library/react";
import {afterEach,expect,it,vi} from "vitest";
import {syncUrl,useCanvasDoc} from "@/canvas/useCanvasDoc";

type ProviderOptions={
  url:string;name:string;document:import("yjs").Doc;token:()=>Promise<string>;
  onSynced:(value:{state:boolean})=>void;onAuthenticationFailed:()=>void;
  onStatus:(value:{status:"connecting"|"connected"|"disconnected"})=>void
};
const peers=vi.hoisted(()=>[] as {options:ProviderOptions;destroy:ReturnType<typeof vi.fn>;connect:ReturnType<typeof vi.fn>;disconnect:ReturnType<typeof vi.fn>}[]);
vi.mock("@hocuspocus/provider",()=>({
  HocuspocusProvider:class{
    destroy=vi.fn();
    connect=vi.fn(async()=>{});
    disconnect=vi.fn();
    constructor(options:ProviderOptions){peers.push({options,destroy:this.destroy,connect:this.connect,disconnect:this.disconnect});}
  }
}));
afterEach(()=>{cleanup();peers.length=0;vi.unstubAllGlobals();vi.useRealTimers();localStorage.clear();document.documentElement.removeAttribute("data-stash-canvas-sync");});

it("an old same-id workspace grant is canceled and a denied new grant exposes no document or offline state",async()=>{
  let deliver!:(response:Response)=>void;
  vi.stubGlobal("fetch",vi.fn((path:string)=>path.includes("/west/")?new Promise<Response>(resolve=>{deliver=resolve;}):Promise.resolve(new Response(null,{status:403}))));
  const get=vi.spyOn(Storage.prototype,"getItem"),set=vi.spyOn(Storage.prototype,"setItem");
  try{
    const {result,rerender}=renderHook(({workspaceId,userId})=>useCanvasDoc("same",undefined,{workspaceId,userId,mode:"google"}),{initialProps:{workspaceId:"west",userId:"A"}});
    expect(result.current.doc).toBeNull();
    const west=peers[0]!,pending=west.options.token();
    act(()=>west.options.onSynced({state:true}));
    expect(result.current.doc).toBe(west.options.document);
    rerender({workspaceId:"east",userId:"B"});
    expect(result.current.doc).toBeNull();
    expect(west.destroy).toHaveBeenCalledOnce();
    deliver(Response.json({documentName:"workspace:west:project:same",token:"x".repeat(43)}));
    await expect(pending).rejects.toThrow(/refused/);
    const east=peers[1]!;
    expect(east.options.name).toBe("workspace:east:project:same");
    await expect(east.options.token()).rejects.toThrow(/refused/);
    act(()=>east.options.onAuthenticationFailed());
    expect(result.current.doc).toBeNull();
    expect(east.destroy).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();expect(set).not.toHaveBeenCalled();
  }finally{get.mockRestore();set.mockRestore();}
});


const openAuthority={workspaceId:"personal",userId:"A",mode:"open" as const};
const success=()=>Response.json({documentName:"workspace:personal:project:retry",token:"x".repeat(43)});
it.each(["network","5xx"] as const)("a transient %s grant failure retains the open doc and retries",async failure=>{
  vi.useFakeTimers();
  const fetcher=vi.fn().mockImplementationOnce(()=>failure==="network"?Promise.reject(new Error("temporary")):Promise.resolve(new Response(null,{status:503}))).mockImplementation(()=>Promise.resolve(success()));
  vi.stubGlobal("fetch",fetcher);
  const {result}=renderHook(()=>useCanvasDoc("retry",undefined,openAuthority));
  const p=peers[0]!,doc=result.current.doc!;
  doc.getMap("meta").set("recent","unsaved");
  await expect(p.options.token()).rejects.toThrow();
  act(()=>p.options.onAuthenticationFailed());
  expect(result.current.doc).toBe(doc);
  expect(p.destroy).not.toHaveBeenCalled();
  await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
  expect(p.connect).toHaveBeenCalledOnce();
  await expect(p.options.token()).resolves.toHaveLength(43);
  act(()=>p.options.onSynced({state:true}));
  expect(result.current).toMatchObject({doc,status:"synced"});
});
it("a definite 403 closes the canvas",async()=>{
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(null,{status:403})));
  const {result}=renderHook(()=>useCanvasDoc("retry",undefined,openAuthority));
  const p=peers[0]!;
  await expect(p.options.token()).rejects.toThrow(/refused/);
  act(()=>p.options.onAuthenticationFailed());
  expect(p.destroy).toHaveBeenCalledOnce();
  expect(result.current.doc).toBeNull();
});
it("open denial flushes a pending offline save before destruction",async()=>{
  vi.useFakeTimers();
  vi.stubGlobal("fetch",vi.fn(async()=>new Response(null,{status:403})));
  const {result}=renderHook(()=>useCanvasDoc("retry",undefined,openAuthority));
  result.current.doc!.getMap("meta").set("recent","unsaved");
  const p=peers[0]!;
  await expect(p.options.token()).rejects.toThrow(/refused/);
  act(()=>p.options.onAuthenticationFailed());
  const {loadOfflineState}=await import("@/canvas/useCanvasDoc");
  const Y=await import("yjs");const doc=new Y.Doc();
  try{Y.applyUpdate(doc,loadOfflineState("workspace:personal:project:retry")!);expect(doc.getMap("meta").get("recent")).toBe("unsaved");}finally{doc.destroy();}
});

it("waits for the failed socket to actually disconnect before retrying its grant",async()=>{
  vi.useFakeTimers();
  vi.stubGlobal("fetch",vi.fn().mockRejectedValueOnce(new Error("temporary")).mockResolvedValueOnce(success()));
  const {result}=renderHook(()=>useCanvasDoc("retry",undefined,openAuthority));
  const p=peers[0]!,doc=result.current.doc!;
  act(()=>p.options.onStatus({status:"connected"}));
  await expect(p.options.token()).rejects.toThrow();
  act(()=>p.options.onAuthenticationFailed());
  await act(async()=>{await vi.advanceTimersByTimeAsync(500);});
  expect(p.connect).not.toHaveBeenCalled(); // Provider.connect() is a no-op until the close event.
  act(()=>p.options.onStatus({status:"disconnected"}));
  await act(async()=>{await vi.advanceTimersByTimeAsync(1000);});
  expect(p.connect).toHaveBeenCalledOnce();
  await expect(p.options.token()).resolves.toHaveLength(43);
  act(()=>p.options.onSynced({state:true}));
  expect(result.current).toMatchObject({doc,status:"synced"});
});

it("an unmatched page origin never constructs a canvas provider or obtains a grant",()=>{
  document.documentElement.setAttribute("data-stash-canvas-sync",JSON.stringify({
    localOrigins:["http://127.0.0.1:5694"],remoteOrigin:"https://fixture.example:5696",remoteSyncHost:"fixture.example:5697"
  }));
  const fetcher=vi.fn();vi.stubGlobal("fetch",fetcher);
  const {result}=renderHook(()=>useCanvasDoc("unmatched",undefined,openAuthority));
  expect(result.current).toMatchObject({doc:null,status:"disconnected"});
  expect(peers).toHaveLength(0);
  expect(fetcher).not.toHaveBeenCalled();
  // The non-mounted library placement override cannot bypass runtime selection either.
  expect(syncUrl("ws://127.0.0.1:5695")).toBeNull();
});
