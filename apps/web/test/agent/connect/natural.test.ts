// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Doc } from "yjs";
import { addText, createFrame, setFrameMake } from "@stash/doc";
import { tempStore } from "../server/helpers";

const dir = tempStore("connect-natural");
const view = vi.hoisted(() => ({ frames: [] as unknown[][], items: [] as unknown[], runs: [] as unknown[], fail: null as Error | null, answer: { images: [] as object[], skipped: [] as object[] } }));
vi.mock("@/agent-server/view", () => ({
  viewItems: async (...args: unknown[]) => { view.items.push(args[2]); return view.answer; },
  viewFrames: async (...args: unknown[]) => { view.frames.push(args); view.runs.push(args[0]); if (view.fail) throw view.fail; return { images: [], skipped: [] }; },
}));
let doc: Doc;
vi.mock("../../../../../packages/agent/src/peer", () => ({
  fetchOpenPeerGrant: async () => ({}),
  CanvasPeer: { open: async () => ({ doc, ready() {}, flush() {}, close() {} }) },
}));

const { connectionAccess } = await import("@/agent-server/connect/access");
const { POST } = await import("@/app/api/agent/connect/mcp/route");
const { manage, resetBrokerForTests, authenticate, work, beginMcp } = await import("@/agent-server/connect/broker");
const { personalScope } = await import("@/agent-server/connect/setup-plan");
const { getStore, MakeStore } = await import("@stash/data");
const { fixtureScope } = await import("../../fixture-store");
fixtureScope("paper", "other");

const canvas = { type: "canvas", canvasId: "paper" } as const;
const makeId = "m_" + "1".repeat(32);
const html = "<section>Fold</section>";
const site = { title: "Fold", pages: [{ path: "index", title: "Home", sections: [{ key: "fold", name: "Fold", html }] }] };
const names = ["get_connection", "build_site", "read_site", "change_site", "rebuild_site_section", "view_frame", "view_items"];

let ownerSeq = 0;
function pair(kind: "mcp" | "observer" = "mcp", library = false, seeImages = false) {
  const created = manage("owner-" + (++ownerSeq), { action: "create", kind, name: "Lab", scope: library ? { type: "library" } : canvas, ...(seeImages ? { seeImages: true } : {}) });
  return { token: created.token!, connection: created.connection! };
}
const request = (token: string, method: string, params: unknown = {}) => new Request("http://127.0.0.1:5580/api/agent/connect/mcp", {
  method: "POST", headers: { host: "127.0.0.1:5580", authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
});
const call = (token: string, name: string, args = {}) => POST(request(token, "tools/call", { name, arguments: args }));
async function result(token: string, name: string, args = {}) {
  const r = await call(token, name, args); expect(r.status).toBe(200);
  const { result: res } = await r.json();
  return { error: res.isError === true, text: res.content[0].text as string };
}
async function message(token: string, name: string, args = {}) {
  const res = await result(token, name, args); expect(res.error).toBe(true); return res.text;
}
function accessFor(token: string) {
  const r = request(token, "tools/list", {}), c = authenticate(r, "mcp");
  return { c, api: connectionAccess(r, c, "http://127.0.0.1:5580/api").api };
}

beforeEach(() => {
  doc = new Doc(); resetBrokerForTests(); view.frames.length = 0; view.items.length = 0; view.runs.length = 0; view.fail = null; view.answer = { images: [], skipped: [] };
  vi.stubEnv("STASH_ENABLE_BYOA", "1"); vi.stubEnv("STASH_WEB_PORT", "5580"); vi.stubEnv("STASH_SYNC_PORT", "5581");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "missing" }, { status: 404 })));
});
afterEach(() => { doc.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("Connect natural ergonomics, caps, views & ownership", () => {
  it("orients canvas pairings, gates tools by kind/scope/revoke/expiry, and explains spelling & withheld reasons", async () => {
    const { token } = pair("mcp", false, true);
    const init = await POST(request(token, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "lab", version: "1" } }));
    expect((await init.json()).result.instructions).toContain("get_connection");
    expect((await (await POST(request(token, "tools/list"))).json()).result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(names));

    for (const name of names) {
      expect(await message(pair("mcp", true).token, name)).toMatch(/withheld on this connection.*canvas/i);
      const obs = pair("observer");
      expect(() => authenticate(request(obs.token, "tools/call", { name }), "mcp")).toThrow(/expired or revoked/);
      expect(await message(obs.token, name)).toMatch(/not found/);
      const a = pair("mcp", false, true), b = pair("mcp", false, true);
      manage("owner-" + (ownerSeq - 1), { action: "revoke", id: a.connection.id }); expect((await call(a.token, name)).status).toBe(401);
      const spy = vi.spyOn(Date, "now").mockReturnValue(b.connection.expires);
      expect((await call(b.token, name)).status).toBe(401); spy.mockRestore();
    }

    const plain = pair().token;
    expect(await message(plain, "buld_site")).toContain("build_site");
    expect(await message(plain, "search_library", { query: "paper" })).toMatch(/accepted keys.*\bq\b/i);
    expect(await message(plain, "create_frame", { make: "site" })).toMatch(/accepted keys.*makeType/i);
    expect(await message(plain, "remove_nodes")).toMatch(/withheld.*deletion/i);
    expect(await message(plain, "generate_image")).toMatch(/withheld.*spend/i);
    for (const name of ["view_items", "view_frame"]) expect(await message(plain, name)).toMatch(/withheld.*images/i);
    expect(() => pair("mcp", true, true)).toThrow(/canvas/); expect(() => pair("observer", false, true)).toThrow(/canvas/);

    // Keeps site & image tools off companion jobs, library, observers; restart explains 401.
    const comp = manage("owner", { action: "create", kind: "companion", name: "Job", scope: canvas });
    const w = authenticate(request(comp.token!, "ping"), "companion");
    manage("owner", { action: "send", id: w.id, message: "Arrange" }); work(w, { action: "poll" });
    const approved = work(w, { action: "approve", jobId: w.job!.id }) as { token: string };
    for (const tok of [approved.token, pair("mcp", true).token, pair("observer").token]) {
      const list = (await (await POST(request(tok, "tools/list"))).json()).result.tools.map((t: { name: string }) => t.name);
      for (const n of names) expect(list).not.toContain(n);
    }
    resetBrokerForTests();
    const afterRestart = await POST(request(plain, "initialize"));
    expect(afterRestart.status).toBe(401); expect(await afterRestart.text()).toMatch(/restart.*new pairing/i);
  });

  it("passes a closer look at a long page through to the view", async () => {
    const { token } = pair("mcp", false, true), items = [{ itemId: "paper", part: null, stops: [2] }, { itemId: "paper", part: null, stops: [3, 4] }];
    expect((await result(token, "view_items", { items })).error).toBe(false);
    expect(view.items).toEqual([items]);
  });

  it("enforces rolling view/call/request/siteEdits windows and lifetime calls/views/siteBuilds caps", async () => {
    const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const vTok = pair("mcp", false, true).token;
    for (let i = 0; i < 8; i++) await call(vTok, i % 2 ? "view_items" : "view_frame", i % 2 ? { items: [{ itemId: "paper" }] } : { frameIds: ["paper"] });
    expect(await message(vTok, "view_frame")).toMatch(/view.*limit/i);
    clock.mockReturnValue(now + 60_000); expect(await message(vTok, "view_frame")).not.toMatch(/view.*limit/i);

    const cTok = pair("mcp", true).token;
    for (let i = 0; i < 119; i++) expect((await call(cTok, "get_selection")).status).toBe(200);
    expect(await (await call(cTok, "get_selection")).text()).toContain("0 calls left");
    expect((await call(cTok, "get_selection")).status).toBe(429);
    clock.mockReturnValue(now + 120_000); expect((await call(cTok, "get_selection")).status).toBe(200);

    const pTok = pair("mcp", true).token;
    for (let i = 0; i < 500; i++) expect((await POST(request(pTok, "ping"))).status).toBe(200);
    const blk = await POST(request(pTok, "ping")); expect(blk.status).toBe(429); expect(blk.headers.get("retry-after")).toBe("60");
    clock.mockReturnValue(now + 180_000); expect((await POST(request(pTok, "ping"))).status).toBe(200);

    // Site edits rolling 15-min window + independence across pairings.
    const sTok = pair().token, editSite = (t: string) => message(t, "rebuild_site_section", { makeId, rev: 1, key: "fold", html });
    for (let i = 0; i < 20; i++) expect(await editSite(sTok)).toMatch(/only sites/);
    expect(await editSite(sTok)).toMatch(/siteEdits limit/); expect(await editSite(pair().token)).toMatch(/only sites/);
    clock.mockReturnValue(now + 180_000 + 900_000); expect(await editSite(sTok)).toMatch(/only sites/);

    // Lifetime calls (300), lifetime views (32), lifetime siteBuilds (8).
    const lTok = pair("mcp", false, true).token, t0 = now + 2_000_000;
    for (let i = 0; i < 300; i++) { clock.mockReturnValue(t0 + i * 1000); expect((await call(lTok, "get_selection")).status).toBe(200); }
    const lRes = await call(lTok, "get_selection"); expect(lRes.status).toBe(429);
    expect(await lRes.text()).toMatch(/lifetime calls.*0 calls.*32 views.*8 siteBuilds.*owner.*new pairing/i);

    const lbTok = pair("mcp", false, true).token, t1 = t0 + 1_000_000;
    for (let i = 0; i < 32; i++) { clock.mockReturnValue(t1 + i * 60_000); await call(lbTok, "view_items", { items: [{ itemId: "paper" }] }); }
    expect(await message(lbTok, "view_frame", { frameIds: ["paper"] })).toMatch(/lifetime views.*0 views.*8 siteBuilds/i);
    for (let i = 0; i < 8; i++) {
      clock.mockReturnValue(t1 + (i + 3) * 900_000);
      const { connection, release } = await beginMcp(request(lbTok, "tools/call"), true);
      connection.budget.maker!.siteBuilds = 1; release();
    }
    clock.mockReturnValue(t1 + 11 * 900_000);
    expect(await message(lbTok, "build_site", site)).toMatch(/lifetime siteBuilds.*0 views.*0 siteBuilds/i);
    const infoTxt = (await result(lbTok, "get_connection")).text;
    expect(JSON.parse(infoTxt.slice(infoTxt.indexOf("{")))).toMatchObject({ lifetime: { views: { max: 32, left: 0 }, siteBuilds: { max: 8, left: 0 }, calls: { max: 300, left: 257 } }, limits: { views: { left: 8 }, siteBuilds: { left: 4 } } });
  });

  it("counts the pairing's lifetime views before it suggests another look, also after the minute has reset", async () => {
    view.answer = {
      images: [{ itemId: "page", part: null, title: "Page", width: 10, height: 10, mimeType: "image/jpeg", data: "/9j/2Q==", longPage: { width: 390, height: 8000, stops: 8, columns: 4 } }],
      skipped: [{ itemId: "other", part: null, reason: "this page has 8 stops", again: "Ask for 1 to 8 in another call" }],
    };
    const now = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(now), { token } = pair("mcp", false, true);
    accessFor(token).c.spent.views = 30;
    const look = async () => { const { text } = await result(token, "view_items", { items: [{ itemId: "page" }] }); return { text, meta: JSON.parse(text.slice(text.indexOf("{"))) as { viewsLeft: number } }; };
    const before = await look();
    expect(before.meta.viewsLeft).toBe(1);
    expect(before.text).toMatch(/call view_items again with stops.*Ask for 1 to 8 in another call/s);
    clock.mockReturnValue(now + 60_000);
    const last = await look();
    expect(last.meta).toMatchObject({ viewsLeft: 0, skipped: [{ itemId: "other", reason: "this page has 8 stops" }] });
    expect(last.text).not.toMatch(/again|another call/);
    clock.mockReturnValue(now + 120_000);
    expect(await message(token, "view_items", { items: [{ itemId: "page" }] })).toMatch(/lifetime views.*0 views.*8 siteBuilds/i);
  });

  it("suggests previews after a search only while the pairing has a view left, and otherwise says why not", async () => {
    vi.mocked(fetch).mockImplementation(async () => Response.json({ items: [{ id: "paper", kind: "image", cover: null }] }));
    const { token } = pair("mcp", false, true), { c } = accessFor(token);
    const hint = async () => (await (await call(token, "search_library", { q: "paper" })).json()).result.content[1].text as string;
    c.usage.views.push(...Array(7).fill(Date.now())); c.spent.views = 31;
    expect(await hint()).toMatch(/^For previews call view_items/);
    c.usage.views.push(Date.now());
    expect(await hint()).toBe("View limit reached. Retry after the rolling minute.");
    c.usage.views.length = 0; c.spent.views = 32;
    expect(await hint()).toMatch(/^Lifetime views cap reached\..* 0 views/);
  });

  it("enforces site/make ownership, read-only selection errors, view refunds, scroll forwarding, and search hints", async () => {
    const foreignFrame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "agent:other");
    expect(await message(pair().token, "read_site", { frameId: foreignFrame })).toMatch(/only.*this pairing made.*selection/i);
    expect(await message(pair().token, "build_site", { frameId: foreignFrame, ...site })).toMatch(/only objects this pairing made/);
    expect(await message(pair().token, "rebuild_site_section", { makeId, rev: 1, key: "fold", html })).toMatch(/only sites this pairing made/);
    expect(fetch).not.toHaveBeenCalled();

    const p = pair(), ownFrame = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, `agent:byoa.${p.connection.id}`);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ make: { id: makeId, makeType: "site", frameId: ownFrame, canvasId: "other" } }, { status: 201 }));
    expect(await message(p.token, "build_site", { frameId: ownFrame, ...site })).toMatch(/only sites this pairing made/);
    expect(authenticate(request(p.token, "tools/list"), "mcp").siteMakes.has(makeId)).toBe(false);

    for (const body of [{ canvasId: "other", makeType: "site" }, { canvasId: "paper", makeType: "board" }]) {
      const { api } = accessFor(pair().token);
      expect((await api("/makes", { method: "POST", body: JSON.stringify(body) })).status).toBe(403);
    }
    const { api, c } = accessFor(pair().token); c.siteMakes.add(makeId);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ state: { makeId, canvasId: "other", frameId: "bad", rev: 2 } }));
    expect((await api("/makes/" + makeId + "/site", { method: "POST", body: "{}" })).status).toBe(200);
    expect(c.siteReviews.size).toBe(0);

    // Bad view args don't charge; scroll position forwards; 400 refunds while 409 charges.
    const { token: vt } = pair("mcp", false, true);
    await message(vt, "view_items", { items: [] }); await message(vt, "view_items"); await message(vt, "view_frame");
    expect(accessFor(vt).c.usage.views).toHaveLength(0);
    const scroll = { width: 390, act: 1, progress: 0.5 };
    expect((await call(vt, "view_frame", { frameIds: ["paper"], site: scroll })).status).toBe(200);
    expect(view.frames[0]![6]).toEqual(scroll);
    const { AgentHttpError } = await import("@/agent-server/errors");
    const vc = accessFor(pair("mcp", false, true).token);
    view.fail = new AgentHttpError(400, "site requires one site without timesMs: a selected one, or one built or changed in this chat");
    const m400 = await message(pair("mcp", false, true).token, "view_frame", { frameIds: ["paper"], site: scroll });
    expect(m400).toMatch(/site requires one site/); expect(m400).not.toMatch(/not reachable/);
    const vt2 = pair("mcp", false, true).token;
    await message(vt2, "view_frame", { frameIds: ["paper"], site: scroll });
    expect(accessFor(vt2).c.spent.views).toBe(0);
    view.fail = new AgentHttpError(409, "the run has ended");
    await message(vt2, "view_frame", { frameIds: ["paper"] });
    expect(accessFor(vt2).c.spent.views).toBe(1);
    view.fail = null; void vc;

    // Live foreign text error + search preview hint with/without seeImages.
    const liveTok = manage("owner", { action: "create", kind: "mcp", name: "Lab", scope: canvas, live: true }).token!;
    const bf = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, "agent:other");
    const nt = addText(doc, { frameId: bf, text: "Orig", x: 0, y: 0, width: 128, height: 40 }, "agent:other");
    const err = await message(liveTok, "set_text", { nodeId: nt, text: "Changed" });
    expect(err).toMatch(/only objects this pairing made.*selection is read-only.*get_canvas.*mine/i);
    for (const seeImages of [true, false]) {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ items: [{ id: "paper", kind: "image", cover: null }] }));
      const res = (await (await call(pair("mcp", false, seeImages).token, "search_library", { q: "paper" })).json()).result;
      expect(JSON.stringify(res.content)).toMatch(seeImages ? /view_items.*itemId/ : /owner.*images/i);
    }
  });
});

describe("Spec 2A peer site read-only access", () => {
  function peerSite(owner: string, canvasId = "paper", makeFrame?: string) {
    const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, `agent:byoa.${owner}`);
    const store = new MakeStore(getStore(personalScope()));
    const make = store.ensure({ canvasId, frameId: makeFrame ?? frameId, makeType: "site", title: "Fold" });
    store.update(make.id, {}, { bumpRev: true });
    setFrameMake(doc, frameId, make.id, `agent:byoa.${owner}`);
    return { frameId, makeId: make.id, makeFrame: makeFrame ?? frameId, canvasId };
  }
  function serve(s: { makeId: string; makeFrame: string; canvasId: string }) {
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname !== `/api/makes/${s.makeId}/site`) return Response.json({ error: "missing" }, { status: 404 });
      if (url.searchParams.get("view") === "read") return Response.json({ makeId: s.makeId, rev: 1, title: "Fold", pages: [{ path: "index", title: "Home", sections: [{ key: "fold", name: "Fold" }] }], fragments: [], theme: { palette: [], fonts: [], colors: [], named: [] } });
      return Response.json({ makeId: s.makeId, title: "Fold", canvasId: s.canvasId, frameId: s.makeFrame, rev: 1, pages: [], versions: [], spec: null, lastExport: null });
    });
  }
  const methods = () => vi.mocked(fetch).mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method ?? "GET");

  it("reads another pairing's built site on this canvas without adding siteMakes, refuses writes/other canvases/revoked, and gates view_frame", async () => {
    const a = pair(), b = pair(), on = pair("mcp", false, true), ps = peerSite(b.connection.id);
    serve(ps);
    const r = await result(a.token, "read_site", { frameId: ps.frameId });
    expect(r.error).toBe(false); expect(r.text).toContain(`"makeId":"${ps.makeId}"`);
    expect(methods().every((m) => m === "GET")).toBe(true);
    expect(authenticate(request(a.token, "tools/list"), "mcp").siteMakes.has(ps.makeId)).toBe(false);
    expect((await result(a.token, "get_connection")).text).toMatch(/other agents' built sites on this canvas.*read only/i);

    for (const [name, args] of [
      ["change_site", { frameId: ps.frameId, expectRev: 1, ops: [{ op: "section", key: "fold", html }] }],
      ["rebuild_site_section", { makeId: ps.makeId, rev: 1, key: "fold", html }],
      ["build_site", { frameId: ps.frameId, ...site }],
    ] as const) expect(await message(a.token, name, args)).toMatch(/only (objects|sites) this pairing made/);
    expect(methods().filter((m) => m !== "GET")).toEqual([]);

    const { api } = accessFor(a.token); vi.mocked(fetch).mockClear();
    for (const [path, init] of [
      [`/makes/${ps.makeId}/site`, { method: "POST", body: "{}" }], [`/makes/${ps.makeId}/versions`, undefined],
      [`/makes/${ps.makeId}/site?view=read&mode=edit`, undefined], [`/makes/${ps.makeId}/site?view=edit`, undefined],
      [`/makes/${ps.makeId}/site`, { method: "GET", body: "{}" }],
    ] as const) expect((await api(path, init)).status).toBe(403);
    expect(fetch).not.toHaveBeenCalled();

    // Foreign canvas + stale frame binding + revoked pairing.
    const foreign = peerSite(b.connection.id, "other"); serve(foreign);
    expect((await result(a.token, "read_site", { frameId: foreign.frameId })).error).toBe(true); expect(fetch).not.toHaveBeenCalled();
    const stale = peerSite(b.connection.id, "paper", "elsewhere"); serve(stale);
    const out = await result(a.token, "read_site", { frameId: stale.frameId }); expect(out.error).toBe(true); expect(out.text).not.toContain("Fold");

    // view_frame: images off -> withheld, images on -> canvasSiteReads, spent views -> refused.
    expect((await result(a.token, "view_frame", { frameIds: [ps.frameId] })).text).toMatch(/withheld.*images/i);
    expect(view.runs).toHaveLength(0);
    await call(on.token, "view_frame", { frameIds: [ps.frameId] });
    expect(view.runs[0]).toMatchObject({ canvasSiteReads: true, scope: "canvas:paper" });
    authenticate(request(on.token, "tools/list"), "mcp").spent.views = 32;
    expect((await result(on.token, "view_frame", { frameIds: [ps.frameId] })).text).toMatch(/lifetime views/i);
    expect(view.runs).toHaveLength(1);

    manage("owner-" + (ownerSeq - 2), { action: "revoke", id: a.connection.id }); vi.mocked(fetch).mockClear();
    expect((await call(a.token, "read_site", { frameId: ps.frameId })).status).toBe(401); expect(fetch).not.toHaveBeenCalled();
  });
});
