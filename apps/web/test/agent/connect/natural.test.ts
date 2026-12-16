// @vitest-environment node
import { connectionAccess } from "@/agent-server/connect/access";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { Doc } from "yjs";
import { addText, createFrame } from "@stash/doc";
import { POST } from "@/app/api/agent/connect/mcp/route";
import { manage, resetBrokerForTests, authenticate, work, beginMcp } from "@/agent-server/connect/broker";

const view = vi.hoisted(() => ({ frames: [] as unknown[][], fail: null as Error | null }));
vi.mock("@/agent-server/view", () => ({
  viewItems: async () => ({ images: [], skipped: [] }),
  viewFrames: async (...args: unknown[]) => { view.frames.push(args); if (view.fail) throw view.fail; return { images: [], skipped: [] }; },
}));
let doc: Doc;
vi.mock("../../../../../packages/agent/src/peer", () => ({
  fetchOpenPeerGrant: async () => ({}),
  CanvasPeer: { open: async () => ({ doc, ready() {}, flush() {}, close() {} }) },
}));
const canvas = { type: "canvas", canvasId: "paper" } as const;
function pair(kind: "mcp" | "observer" = "mcp", library = false, seeImages = false) {
  const created = manage("owner", { action: "create", kind, name: "Lab", scope: library ? { type: "library" } : canvas,
    ...(seeImages ? { seeImages: true } : {}) });
  if (!created.token || !created.connection) throw Error("missing pairing");
  return {token:created.token, connection:created.connection};
}
function request(token: string, method: string, params: unknown) {
  return new Request("http://127.0.0.1:5580/api/agent/connect/mcp", {
    method: "POST", headers: { host: "127.0.0.1:5580", authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
const call = (token: string, name: string, args = {}) => POST(request(token, "tools/call", { name, arguments: args }));
async function message(token: string, name: string, args = {}) {
  const r = await call(token, name, args);
  expect(r.status).toBe(200);
  const { result } = await r.json();
  expect(result.isError).toBe(true);
  return result.content[0].text as string;
}
beforeEach(() => {
  doc = new Doc();
  resetBrokerForTests();
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  vi.stubEnv("STASH_WEB_PORT", "5580");
  vi.stubEnv("STASH_SYNC_PORT", "5581");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "missing" }, { status: 404 })));
});
afterEach(() => { doc.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const names = ["get_connection", "build_site", "read_site", "change_site", "rebuild_site_section", "view_frame", "view_items"];
it("orients a canvas pairing and lists only granted tools", async () => {
  const { token } = pair("mcp", false, true);
  const init = await POST(request(token, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "lab", version: "1" } }));
  expect((await init.json()).result.instructions).toContain("get_connection");
  const list = await POST(request(token, "tools/list", {}));
  expect((await list.json()).result.tools.map((t: {name:string}) => t.name)).toEqual(expect.arrayContaining(names));
});
for (const name of names) {
  it(name + " refuses library and observer", async () => {
    expect(await message(pair("mcp", true).token, name)).toMatch(/withheld on this connection.*canvas/i);
    const observer = pair("observer");
    expect(() => authenticate(request(observer.token, "tools/call", { name }), "mcp")).toThrow(/expired or revoked/);
    expect(await message(observer.token, name)).toMatch(/not found/);
  });
  it(name + " refuses revoke and expiry", async () => {
    const a = pair("mcp", false, true), b = pair("mcp", false, true);
    manage("owner", { action: "revoke", id: a.connection.id });
    expect((await call(a.token, name)).status).toBe(401);
    vi.spyOn(Date, "now").mockReturnValue(b.connection.expires);
    expect((await call(b.token, name)).status).toBe(401);
  });
}
it("teaches spelling, accepted keys and withheld reasons", async () => {
  const { token } = pair();
  expect(await message(token, "buld_site")).toContain("build_site");
  expect(await message(token, "search_library", { query: "paper" })).toMatch(/accepted keys.*\bq\b/i);
  expect(await message(token, "create_frame", { make: "site" })).toMatch(/accepted keys.*makeType/i);
  expect(await message(token, "remove_nodes")).toMatch(/withheld.*deletion/i);
  expect(await message(token, "generate_image")).toMatch(/withheld.*spend/i);
});
it("explains that selection never grants ownership", async () => {
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "agent:other");
  expect(await message(pair().token, "read_site", { frameId })).toMatch(/only.*this pairing made.*selection/i);
});
it("refuses an ungranted view and invalid scope grants", async () => {
  for (const name of ["view_items", "view_frame"]) expect(await message(pair().token, name)).toMatch(/withheld.*images/i);
  expect(() => pair("mcp", true, true)).toThrow(/canvas/);
  expect(() => pair("observer", false, true)).toThrow(/canvas/);
});
it("enforces a shared rolling view window", async () => {
  const { token } = pair("mcp", false, true);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  for (let i = 0; i < 8; i++) {
    if (i % 2) await call(token, "view_items", {items:[{itemId:"paper"}]});
    else await call(token, "view_frame", {frameIds:["paper"]});
  }
  expect(await message(token, "view_frame")).toMatch(/view.*limit/i);
  clock.mockReturnValue(now + 60_000);
  expect(await message(token, "view_frame")).not.toMatch(/view.*limit/i);
});
it("warns near the call cap and reopens after a rolling minute", async () => {
  const { token } = pair("mcp", true);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  for (let i = 0; i < 119; i++) expect((await call(token, "get_selection")).status).toBe(200);
  const last = await call(token, "get_selection");
  expect(await last.text()).toContain("0 calls left");
  expect((await call(token, "get_selection")).status).toBe(429);
  clock.mockReturnValue(now + 60_000);
  expect((await call(token, "get_selection")).status).toBe(200);
});

const makeId = "m_" + "1".repeat(32);
const html = "<section>Fold</section>";
const site = { title: "Fold", pages: [{ path: "index", title: "Home", sections: [{ key: "fold", name: "Fold", html }] }] };
it("refuses another pairing's site frame before creating a make", async () => {
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "agent:other");
  expect(await message(pair().token, "build_site", { frameId, ...site })).toMatch(/only objects this pairing made/);
  expect(fetch).not.toHaveBeenCalled();
});
it("refuses another canvas's make even on a matching frame id", async () => {
  const { token, connection } = pair();
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, `agent:byoa.${connection.id}`);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ make: { id: makeId, makeType: "site", frameId, canvasId: "other" } }, { status: 201 }));
  expect(await message(token, "build_site", { frameId, ...site })).toMatch(/only sites this pairing made/);
  expect(authenticate(request(token, "tools/list", {}), "mcp").siteMakes.has(makeId)).toBe(false);
});
it("refuses foreign make ids before a rebuild can read them", async () => {
  const args = { makeId, rev: 1, key: "fold", html };
  expect(await message(pair().token, "rebuild_site_section", args)).toMatch(/only sites this pairing made/);
  expect(fetch).not.toHaveBeenCalled();
});
it("returns site edit units after 15 minutes and keeps the other pairing independent", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { token } = pair();
  const edit = (t:string) => message(t, "rebuild_site_section", { makeId, rev: 1, key: "fold", html });
  for (let i=0;i<20;i++) expect(await edit(token)).toMatch(/only sites/);
  expect(await edit(token)).toMatch(/siteEdits limit/);
  expect(await edit(pair().token)).toMatch(/only sites/);
  clock.mockReturnValue(now + 900_000);
  expect(await edit(token)).toMatch(/only sites/);
});

it("limits all requests to 500 per rolling minute", async () => {
  const { token } = pair("mcp", true);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const ping = () => POST(request(token, "ping", {}));
  for (let i = 0; i < 500; i++) expect((await ping()).status).toBe(200);
  const blocked = await ping();
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("retry-after")).toBe("60");
  clock.mockReturnValue(now + 60_000);
  expect((await ping()).status).toBe(200);
});

it("keeps site and image tools off companion jobs, library and observers", async () => {
  const created = manage("owner", { action:"create", kind:"companion", name:"Job", scope:canvas });
  const worker = authenticate(request(created.token!, "ping", {}), "companion");
  manage("owner", { action:"send", id:worker.id, message:"Arrange" });
  work(worker, { action:"poll" });
  const approved = work(worker, { action:"approve", jobId:worker.job!.id });
  if (!("token" in approved) || !approved.token) throw Error("missing job");
  for (const token of [approved.token, pair("mcp", true).token, pair("observer").token]) {
    const list = (await (await POST(request(token, "tools/list", {}))).json()).result.tools;
    for (const name of names) expect(list.map((t:{name:string}) => t.name)).not.toContain(name);
  }
});

it("stops a loop at the pairing lifetime with spare burst calls", async () => {
  const { token } = pair("mcp", false, true);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now");
  for (let i=0; i<300; i++) {
    clock.mockReturnValue(now + i * 1000);
    expect((await call(token, "get_selection")).status).toBe(200);
  }
  const res = await call(token, "get_selection");
  expect(res.status).toBe(429);
  expect(await res.text()).toMatch(/lifetime calls.*0 calls.*32 views.*8 siteBuilds.*owner.*new pairing/i);
});

function accessFor(token:string) {
  const req = request(token, "tools/list", {});
  const c = authenticate(req, "mcp");
  return { c, api: connectionAccess(req, c, "http://127.0.0.1:5580/api").api };
}
const post = (body:unknown) => ({ method:"POST", body:JSON.stringify(body) });
it.each([{ canvasId:"other", makeType:"site" }, { canvasId:"paper", makeType:"board" }])(
  "refused /makes leaves no make for $canvasId $makeType", async body => {
    const {api} = accessFor(pair().token);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({make:{...body,id:makeId}}, {status:201}));
    expect((await api("/makes", post(body))).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();
  });
it("preserves successful site writes without granting a mismatched review", async () => {
  const {api,c} = accessFor(pair().token);
  c.siteMakes.add(makeId);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({state:{makeId,canvasId:"other",frameId:"bad",rev:2}}));
  expect((await api("/makes/"+makeId+"/site", post({}))).status).toBe(200);
  expect(c.siteReviews.size).toBe(0);
});
it("does not charge a view for bad arguments or empty selections", async () => {
  const {token} = pair("mcp",false,true);
  await message(token,"view_items",{items:[]});
  await message(token,"view_items");
  await message(token,"view_frame");
  expect(accessFor(token).c.usage.views).toHaveLength(0);
});
it("forwards a site scroll position to the frame view", async () => {
  const {token} = pair("mcp",false,true);
  view.frames.length = 0;
  const site = {width:390,act:1,progress:0.5};
  expect((await call(token,"view_frame",{frameIds:["paper"],site})).status).toBe(200);
  expect(view.frames).toHaveLength(1);
  expect(view.frames[0]![6]).toEqual(site);
});
it("refunds a view the renderer refused as a bad request and keeps the charge for other failures", async () => {
  const {token} = pair("mcp",false,true);
  const {AgentHttpError} = await import("@/agent-server/errors");
  const c = accessFor(token).c;
  try {
    view.fail = new AgentHttpError(400,"site requires one built site written this run without timesMs");
    const refused = await message(token,"view_frame",{frameIds:["paper"],site:{width:390,act:0,progress:0.5}});
    expect(refused).toMatch(/site requires one built site/);
    expect(refused).not.toMatch(/not reachable/);
    expect(c.usage.views).toHaveLength(0);
    expect(c.spent.views).toBe(0);
    view.fail = new AgentHttpError(409,"the run has ended");
    await message(token,"view_frame",{frameIds:["paper"]});
    expect(c.usage.views).toHaveLength(1);
    expect(c.spent.views).toBe(1);
  } finally { view.fail = null; }
});
it("explains a server restart on initialize", async () => {
  const {token} = pair();
  resetBrokerForTests();
  const res = await POST(request(token,"initialize",{}));
  expect(res.status).toBe(401);
  expect(await res.text()).toMatch(/restart.*new pairing/i);
});
it("explains read-only live selection on a foreign text layer", async () => {
  const {token} = manage("owner",{ action:"create", kind:"mcp", name:"Lab", scope:canvas, live:true });
  const frameId = createFrame(doc,{makeType:"board",presetId:"board-free",x:0,y:0},"agent:other");
  const nodeId = addText(doc,{frameId,text:"Original",x:0,y:0,width:128,height:40},"agent:other");
  const error = await message(token!,"set_text",{nodeId,text:"Changed"});
  expect(error).toMatch(/only objects this pairing made.*selection is read-only.*get_canvas.*mine/i);
  expect(error).not.toContain("is not selected");
});
it.each([true,false])("explains search previews with images %s", async seeImages => {
  const {token} = pair("mcp",false,seeImages);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({items:[{id:"paper",kind:"image",cover:null}]}));
  const result = (await (await call(token,"search_library",{q:"paper"})).json()).result;
  expect(result.content[0].text).toContain('"cover":null');
  expect(JSON.stringify(result.content)).toMatch(seeImages ? /view_items.*itemId/ : /owner.*images/i);
});

it("keeps lifetime views and builds spent across rolling windows", async () => {
  const {token} = pair("mcp",false,true);
  const now = Date.now();
  const clock = vi.spyOn(Date,"now");
  for (let i=0;i<32;i++) {
    clock.mockReturnValue(now + i * 60_000);
    await call(token,"view_items",{items:[{itemId:"paper"}]});
  }
  expect(await message(token,"view_frame",{frameIds:["paper"]})).toMatch(/lifetime views.*0 views.*8 siteBuilds/i);
  for (let i=0;i<8;i++) {
    clock.mockReturnValue(now + (i+3) * 900_000);
    const {connection,release} = await beginMcp(request(token,"tools/call",{}),true);
    connection.budget.maker!.siteBuilds = 1;
    release();
  }
  clock.mockReturnValue(now + 11 * 900_000);
  expect(await message(token,"build_site",site)).toMatch(/lifetime siteBuilds.*0 views.*0 siteBuilds/i);
  const result = (await (await call(token,"get_connection")).json()).result.content[0].text;
  const info = JSON.parse(result.slice(result.indexOf("{")));
  expect(info.lifetime).toMatchObject({views:{max:32,left:0},siteBuilds:{max:8,left:0},calls:{max:300,left:257}});
  expect(info.limits).toMatchObject({views:{left:8},siteBuilds:{left:4}});
});
