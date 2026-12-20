// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { fixtureScope } from "../fixture-store";
import { cleanupTempStore, initTempStore, mctx } from "./library/helpers";

// make_brand_kit and compose_ad against the real makes and brand-kit routes, in process (the #4 review of 8b00c76,
// blocker 1). POST /api/makes answers 200 with a fresh draft another client made for the call's new frame (the person's
// panel, say), or 201 with the call's own; the person then saves their own composition before the call's derive or
// compose-ad request arrives. The call carries the rev POST /makes answered into that request, the route checks it in
// the store transaction that writes, and the call fails, leaving the person's work as they saved it. The sync server is
// stood in for by one document per canvas, which is also the call's canvas copy.

const dir = initTempStore("stash-brand-rev-");
const docs = new Map<string, Y.Doc>();
vi.mock("@/agent-server/canvas-peer", async (orig) => {
  const real = await orig<typeof import("@/agent-server/canvas-peer")>();
  return { ...real, withCanvasPeer: async <T,>(name: string, fn: (doc: Y.Doc) => T) => fn(docs.get(name.replace(/^workspace:personal:project:/, ""))!) };
});
// no library in public mode: the kit's font list is empty, as for a library with no font-family item
vi.mock("@/library/server/catalog", async (orig) => ({ ...(await orig<object>()), listItems: () => ({ items: [], total: 0, nextCursor: null }) }));
const { getStore, MakeStore } = await import("@stash/data");
const { createCanvasDoc, getFrame } = await import("@stash/doc");
const { TOOL_HANDLERS: H } = await import("@stash/agent/tools");
const { readConfig } = await import("@stash/agent/config");
const makesRoute = await import("@/app/api/makes/route");
const brandRoute = await import("@/app/api/makes/[makeId]/brand-kit/route");
type Ctx = import("@stash/agent/tools").ToolContext;

const makes = () => new MakeStore(getStore(fixtureScope()));
const THEIRS = { theirs: "the person's own composition" };
type Hooks = { beforeMake?: (body: { canvasId: string; frameId: string; makeType: string }) => void; beforeKit?: (makeId: string, body: { action: string }) => void };
/** The call's tool context on canvas `canvasId`: its web API calls go to the real routes, `hooks` running first. */
function agent(canvasId: string, hooks: Hooks): { ctx: Ctx; kit: { action: string; expectRev?: unknown }[] } {
  const doc = createCanvasDoc(), kit: { action: string; expectRev?: unknown }[] = [];
  docs.set(canvasId, doc);
  const config = readConfig({
    STASH_API: "http://127.0.0.1:5342/api", STASH_SYNC: "ws://127.0.0.1:5347", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: "r_" + "e".repeat(32),
    STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
  });
  const api: Ctx["api"] = async (path, init) => {
    const method = init?.method ?? "GET", body = typeof init?.body === "string" ? init.body : undefined;
    const req = new Request(`http://127.0.0.1:5342/api${path}`, { method, headers: { "content-type": "application/json" }, body });
    if (path === "/makes" && method === "POST") { hooks.beforeMake?.(JSON.parse(body!)); return makesRoute.POST(req); }
    const m = /^\/makes\/([^/]+)\/brand-kit$/.exec(path);
    if (m && method === "POST") {
      const id = decodeURIComponent(m[1]!), parsed = JSON.parse(body!) as { action: string };
      kit.push(parsed);
      hooks.beforeKit?.(id, parsed);
      return brandRoute.POST(req, mctx(id));
    }
    throw new Error(`unrouted API call ${method} ${path}`);
  };
  return { ctx: { config, api, canvas: doc, flush: async () => {}, budget: { generations: 0, removals: 0 } } as Ctx, kit };
}
const TOOLS = [
  ["make_brand_kit", "brand-kit", "derive", (ctx: Ctx) => H.make_brand_kit(ctx, { name: "Ember", palette: ["#111111", "#f5f2ec", "#ff5500"] } as never)],
  ["compose_ad", "ad", "compose-ad", (ctx: Ctx) => H.compose_ad(ctx, { presetId: "ad-square", headline: "Hello there" } as never)],
] as const;

beforeAll(() => { fixtureScope("rev-theirs-make_brand_kit", "rev-theirs-compose_ad", "rev-own-make_brand_kit", "rev-own-compose_ad", "rev-clean-make_brand_kit", "rev-clean-compose_ad", "rev-route"); });
afterAll(() => cleanupTempStore(() => getStore(fixtureScope()).close(), dir));

it.each(TOOLS)("%s writes nothing over a fresh draft the person saved before its first write (POST /makes answered 200 at rev 0)", async (name, makeType, action, run) => {
  let theirs = "";
  const { ctx, kit } = agent(`rev-theirs-${name}`, {
    // the person's panel makes a draft for the new frame first: POST /makes answers it, fresh, with 200
    beforeMake: (b) => { theirs = makes().ensure({ canvasId: b.canvasId, frameId: b.frameId, makeType: makeType as never, title: "Theirs" }).id; },
    // and the person saves their own composition before the call's first write reaches the route
    beforeKit: (id, b) => { if (b.action === action) makes().update(id, { spec: THEIRS }, { bumpRev: true }); },
  });
  const err = await run(ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toMatch(new RegExp(`^make ${theirs} changed since this call read it at rev 0 \\(it is at rev 1 now\\), so nothing was written to it`));
  expect(kit.map((k) => [k.action, k.expectRev])).toEqual([[action, 0]]); // the rev POST /makes answered, and no write after it
  expect([makes().get(theirs)?.rev, makes().get(theirs)?.spec]).toEqual([1, THEIRS]);
  expect(err?.message).toContain(`make ${theirs} was kept: it was there before this call`);
});

it.each(TOOLS)("%s writes nothing over its own make when someone saved it before the call's first write (POST /makes answered 201)", async (name, _makeType, action, run) => {
  let mine = "";
  const { ctx } = agent(`rev-own-${name}`, { beforeKit: (id, b) => { if (b.action === action) { mine = id; makes().update(id, { spec: THEIRS }, { bumpRev: true }); } } });
  const err = await run(ctx).then(() => null, (e: Error) => e);
  expect(err?.message).toMatch(new RegExp(`^make ${mine} changed since this call read it at rev 0 \\(it is at rev 1 now\\), so nothing was written to it`));
  expect([makes().get(mine)?.rev, makes().get(mine)?.spec]).toEqual([1, THEIRS]);
});

it.each(TOOLS)("%s goes on as before when nobody changed the make", async (name, _makeType, _action, run) => {
  const { ctx, kit } = agent(`rev-clean-${name}`, {});
  const out = JSON.parse(String(await run(ctx)).replace(/^[^\n]*\n/, "")) as { makeId: string; frameId: string };
  expect(getFrame(ctx.canvas!, out.frameId)?.makeId).toBe(out.makeId);
  expect(kit[0]?.expectRev).toBe(0);
  expect(makes().get(out.makeId)!.rev).toBe(name === "make_brand_kit" ? 2 : 1); // derive and write, or the ad
});

// The route itself, without the tools: expectRev on derive and compose-ad is the schema's own optional field now.
const SPEC = { name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: [] };
const ROUTE = {
  derive: { makeType: "brand-kit", body: { action: "derive", name: "Ember", palette: ["#111111", "#f5f2ec", "#ff5500"] } },
  "compose-ad": { makeType: "ad", body: { action: "compose-ad", width: 1080, height: 1080, headline: "Hello there" } },
} as const;
let frames = 0;
const fresh = (makeType: "brand-kit" | "ad") => makes().ensure({ canvasId: "rev-route", frameId: `01a29279-251a-7abc-9324-0ebb23f3${String(++frames).padStart(4, "0")}`, makeType, title: "Route" });
const post = (makeId: string, body: object) => brandRoute.POST(new Request(`http://127.0.0.1:5342/api/makes/${makeId}/brand-kit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), mctx(makeId));

it.each(Object.keys(ROUTE) as (keyof typeof ROUTE)[])("the route answers 400 to %s with an expectRev that is not a whole number, 0 or more, and writes nothing", async (action) => {
  const { makeType, body } = ROUTE[action], make = fresh(makeType);
  for (const expectRev of [-1, 1.5, "0", null]) expect((await post(make.id, { ...body, expectRev })).status).toBe(400);
  expect(makes().get(make.id)?.rev).toBe(0);
});

it.each(Object.keys(ROUTE) as (keyof typeof ROUTE)[])("the route writes %s without expectRev as before, whatever the make's rev", async (action) => {
  const { makeType, body } = ROUTE[action], make = fresh(makeType);
  makes().update(make.id, { spec: THEIRS }, { bumpRev: true });
  expect((await post(make.id, body)).status).toBe(200);
  expect(makes().get(make.id)?.rev).toBe(2);
});

it.each(Object.keys(ROUTE) as (keyof typeof ROUTE)[])("the route refuses a stale %s (409) and writes a current one", async (action) => {
  const { makeType, body } = ROUTE[action], make = fresh(makeType);
  makes().update(make.id, { spec: THEIRS }, { bumpRev: true });
  const stale = await post(make.id, { ...body, expectRev: 0 });
  expect([stale.status, await stale.json()]).toEqual([409, { error: `make ${make.id} changed since this call read it at rev 0 (it is at rev 1 now), so nothing was written to it`, rev: 1 }]);
  expect([makes().get(make.id)?.rev, makes().get(make.id)?.spec]).toEqual([1, THEIRS]);
  const current = await post(make.id, { ...body, expectRev: 1 });
  expect(current.status).toBe(200);
  expect(makes().get(make.id)?.rev).toBe(2);
});

it("the route refuses a stale compose-ad it does not persist, and answers a current one, writing nothing either way", async () => {
  const make = fresh("ad");
  makes().update(make.id, { spec: THEIRS }, { bumpRev: true });
  const stale = await post(make.id, { ...ROUTE["compose-ad"].body, persist: false, expectRev: 0 });
  expect([stale.status, await stale.json()]).toEqual([409, { error: `make ${make.id} changed since this call read it at rev 0 (it is at rev 1 now), so nothing was written to it`, rev: 1 }]);
  expect((await post(make.id, { ...ROUTE["compose-ad"].body, persist: false, expectRev: 1 })).status).toBe(200);
  expect([makes().get(make.id)?.rev, makes().get(make.id)?.spec]).toEqual([1, THEIRS]);
});

it("the kit's write keeps its own expectRev as before: a stale one is refused with the kit's message, a current one writes", async () => {
  const make = fresh("brand-kit");
  makes().update(make.id, { spec: THEIRS }, { bumpRev: true });
  const stale = await post(make.id, { action: "write", spec: SPEC, expectRev: 0 });
  expect([stale.status, await stale.json()]).toEqual([409, { error: "the kit changed since you opened it", rev: 1 }]);
  expect(makes().get(make.id)?.rev).toBe(1);
  expect((await post(make.id, { action: "write", spec: SPEC, expectRev: 1 })).status).toBe(200);
  expect(makes().get(make.id)?.rev).toBe(2);
});
