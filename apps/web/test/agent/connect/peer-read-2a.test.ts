// @vitest-environment node
/**
 * Spec 2A (owner request 2026-12-15: agents share context): a pairing reads, and with Images on views, a site another
 * pairing built on the same canvas. Every peer write stays refused, the make never joins siteMakes, and another canvas,
 * a stale binding, a revoked pairing and a spent view budget stay refused.
 */
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { Doc } from "yjs";
import { createFrame, setFrameMake } from "@stash/doc";
import { tempStore } from "../server/helpers";

const dir = tempStore("peer-read-2a");
const view = vi.hoisted(() => ({ runs: [] as unknown[] }));
vi.mock("@/agent-server/view", () => ({
  viewItems: async () => ({ images: [], skipped: [] }),
  viewFrames: async (run: unknown) => { view.runs.push(run); return { images: [], skipped: [] }; },
}));
let doc: Doc;
vi.mock("../../../../../packages/agent/src/peer", () => ({
  fetchOpenPeerGrant: async () => ({}),
  CanvasPeer: { open: async () => ({ doc, ready() {}, flush() {}, close() {} }) },
}));
const { connectionAccess } = await import("@/agent-server/connect/access");
const { POST } = await import("@/app/api/agent/connect/mcp/route");
const { manage, resetBrokerForTests, authenticate } = await import("@/agent-server/connect/broker");
const { personalScope } = await import("@/agent-server/connect/setup-plan");
const { getStore, MakeStore } = await import("@stash/data");
const { fixtureScope } = await import("../../fixture-store");
fixtureScope("paper", "other");

const canvas = { type: "canvas", canvasId: "paper" } as const;
function pair(seeImages = false) {
  const created = manage("owner", { action: "create", kind: "mcp", name: "Lab", scope: canvas, ...(seeImages ? { seeImages: true } : {}) });
  if (!created.token || !created.connection) throw Error("missing pairing");
  return { token: created.token, connection: created.connection };
}
function request(token: string, method: string, params: unknown) {
  return new Request("http://127.0.0.1:5580/api/agent/connect/mcp", {
    method: "POST", headers: { host: "127.0.0.1:5580", authorization: "Bearer " + token, accept: "application/json, text/event-stream", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
const call = (token: string, name: string, args = {}) => POST(request(token, "tools/call", { name, arguments: args }));
async function result(token: string, name: string, args = {}) {
  const r = await call(token, name, args);
  expect(r.status).toBe(200);
  const { result } = await r.json();
  return { error: result.isError === true, text: result.content[0].text as string };
}

/** A site frame the other pairing made, bound to a built make of `canvasId` (frameId of the make as given). */
function peerSite(owner: string, canvasId = "paper", makeFrame?: string) {
  const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, `agent:byoa.${owner}`);
  const store = new MakeStore(getStore(personalScope()));
  const make = store.ensure({ canvasId, frameId: makeFrame ?? frameId, makeType: "site", title: "Fold" });
  store.update(make.id, {}, { bumpRev: true });
  setFrameMake(doc, frameId, make.id, `agent:byoa.${owner}`);
  return { frameId, makeId: make.id, makeFrame: makeFrame ?? frameId, canvasId };
}
/** The web API behind the pairing: the site's state and its read projection, answered from the make. */
function serve(site: { makeId: string; makeFrame: string; canvasId: string }) {
  vi.mocked(fetch).mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname !== `/api/makes/${site.makeId}/site`) return Response.json({ error: "missing" }, { status: 404 });
    if (url.searchParams.get("view") === "read") {
      return Response.json({ makeId: site.makeId, rev: 1, title: "Fold", pages: [{ path: "index", title: "Home", sections: [{ key: "fold", name: "Fold" }] }],
        fragments: [], theme: { palette: [], fonts: [], colors: [], named: [] } });
    }
    return Response.json({ makeId: site.makeId, title: "Fold", canvasId: site.canvasId, frameId: site.makeFrame, rev: 1, pages: [], versions: [], spec: null, lastExport: null });
  });
}
const methods = () => vi.mocked(fetch).mock.calls.map(([, init]) => (init as RequestInit | undefined)?.method ?? "GET");

beforeEach(() => {
  doc = new Doc();
  resetBrokerForTests();
  vi.stubEnv("STASH_ENABLE_BYOA", "1");
  vi.stubEnv("STASH_WEB_PORT", "5580");
  vi.stubEnv("STASH_SYNC_PORT", "5581");
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "missing" }, { status: 404 })));
  view.runs.length = 0;
});
afterEach(() => { doc.destroy(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("reads the other pairing's built site of this canvas and never adds its make to siteMakes", async () => {
  const a = pair(), b = pair();
  const site = peerSite(b.connection.id);
  serve(site);
  const read = await result(a.token, "read_site", { frameId: site.frameId });
  expect(read.error).toBe(false);
  expect(read.text).toContain(`"makeId":"${site.makeId}"`);
  expect(read.text).toContain(`"title":"Fold"`);
  expect(methods().every((m) => m === "GET")).toBe(true);
  expect(authenticate(request(a.token, "tools/list", {}), "mcp").siteMakes.has(site.makeId)).toBe(false);
  expect((await result(a.token, "get_connection")).text).toMatch(/other agents' built sites on this canvas.*read only/i);
});

it("refuses every peer write with the current ownership text and sends no write", async () => {
  const a = pair(), b = pair();
  const site = peerSite(b.connection.id);
  serve(site);
  const html = "<section>Fold</section>";
  for (const [name, args] of [
    ["change_site", { frameId: site.frameId, expectRev: 1, ops: [{ op: "section", key: "fold", html }] }],
    ["rebuild_site_section", { makeId: site.makeId, rev: 1, key: "fold", html }],
    ["build_site", { frameId: site.frameId, title: "Fold", pages: [{ path: "index", title: "Home", sections: [{ key: "fold", name: "Fold", html }] }] }],
  ] as const) {
    const out = await result(a.token, name, args);
    expect(out.error).toBe(true);
    expect(out.text).toMatch(/only (objects|sites) this pairing made/);
  }
  expect(methods().filter((m) => m !== "GET")).toEqual([]);
  // The raw API: a write, another path, an unknown query key and a body all stay refused for a peer make.
  const req = request(a.token, "tools/list", {});
  const api = connectionAccess(req, authenticate(req, "mcp"), "http://127.0.0.1:5580/api").api;
  vi.mocked(fetch).mockClear();
  for (const [path, init] of [
    [`/makes/${site.makeId}/site`, { method: "POST", body: "{}" }],
    [`/makes/${site.makeId}/versions`, undefined],
    [`/makes/${site.makeId}/site?view=read&mode=edit`, undefined],
    [`/makes/${site.makeId}/site?view=edit`, undefined],
    [`/makes/${site.makeId}/site`, { method: "GET", body: "{}" }],
  ] as const) expect((await api(path, init)).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

it("refuses a make of another canvas before any request, and a binding to another frame", async () => {
  const a = pair(), b = pair();
  const foreign = peerSite(b.connection.id, "other");
  serve(foreign);
  expect((await result(a.token, "read_site", { frameId: foreign.frameId })).error).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
  const stale = peerSite(b.connection.id, "paper", "elsewhere");
  serve(stale);
  const out = await result(a.token, "read_site", { frameId: stale.frameId });
  expect(out.error).toBe(true);
  expect(out.text).not.toContain("Fold");
});

it("a revoked pairing reads nothing", async () => {
  const a = pair(), b = pair();
  const site = peerSite(b.connection.id);
  serve(site);
  manage("owner", { action: "revoke", id: a.connection.id });
  expect((await call(a.token, "read_site", { frameId: site.frameId })).status).toBe(401);
  expect(fetch).not.toHaveBeenCalled();
});

it("view_frame: Images off returns no image; Images on asks for a peer read; a spent budget renders nothing", async () => {
  const off = pair(), b = pair(), on = pair(true);
  const site = peerSite(b.connection.id);
  expect((await result(off.token, "view_frame", { frameIds: [site.frameId] })).text).toMatch(/withheld.*images/i);
  expect(view.runs).toHaveLength(0);
  await call(on.token, "view_frame", { frameIds: [site.frameId] });
  expect(view.runs).toHaveLength(1);
  expect(view.runs[0]).toMatchObject({ canvasSiteReads: true, scope: "canvas:paper" });
  const req = request(on.token, "tools/list", {});
  authenticate(req, "mcp").spent.views = 32;
  expect((await result(on.token, "view_frame", { frameIds: [site.frameId] })).text).toMatch(/lifetime views/i);
  expect(view.runs).toHaveLength(1);
});
