import { stripFailureMarker } from "@stash/schema";
// @vitest-environment node
// Lane 8, scenario 2 (agent path): research returns 20 results from two explicitly chosen sources, the agent saves 8
// of them with their provenance, makes a new canvas and places what it saved. Two saves and one placement fail
// transiently; retrying only the failed subset, plus re-sending work that already landed, leaves exactly one node per
// selected result and one library item per URL. A save sends its result's id and whole provenance back unchanged and
// only a claim that names one search is verified; refusals say whether they are retryable; and a person's later save of
// a researched item makes the run's undo refuse with dependents_added, writing nothing. Real runner, real MCP server
// (scripted fake CLI), real routes, real sync server. Search adapters, DNS and remote fetches are local fixtures.
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { ResearchResultItemSchema, type ChatEvent, type StashItem } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { post, tempStore } from "../server/helpers";
import {
  agentIdentity, apiPortProblems, apiRouter, bounded, chatStream, hookBudget, idRoute, plainRoute, runGuard, scriptedCli, scriptResults, SERVER_STOP_MS,
  SETTLE_JOBS_MS, startSyncHttpOwnPort, stopBudget, syntheticLibrary, toolJson, writeScript, type RouteEntry,
} from "./harness";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), searchInspo: vi.fn(), searchWebReferences: vi.fn(), searchComponents: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("@/maker/web-refs/inspo", async (orig) => ({ ...(await orig<typeof import("@/maker/web-refs/inspo")>()), searchInspo: mocks.searchInspo }));
vi.mock("@/maker/web-refs/service", () => ({ searchWebReferences: mocks.searchWebReferences }));
vi.mock("@/inspo/twentyfirst", () => ({ searchComponents: mocks.searchComponents }));

// This file's data folder and synthetic library: made by its beforeAll (so a run that filters out every test here makes
// neither) and removed by its afterAll, or at once when setup fails part way.
let dir = "", lib = "";
process.env.USER ||= "lane8";

const { getStore } = await import("@stash/data");
const { listItemNodes, root } = await import("@stash/doc");
const { withFixtureDoc, FIXTURE_PORTS } = await import("../../../../sync/test/fixture");
const { agentGlobals, settleJobs } = await import("@/agent-server/state");
const { researchResultId } = await import("@/agent-server/research");
const { solidPng } = await import("@/agent-server/providers/mock");
const chat = await import("@/app/api/agent/chat/route");
const researchRoute = await import("@/app/api/agent/research/route");
const undoRoute = await import("@/app/api/agent/undo/route");
/** Every request body the research route received, in order. */
const researchPosts: Record<string, unknown>[] = [];
const clientAck = await import("@/app/api/agent/client-ack/route");
const itemRoute = await import("@/app/api/items/[id]/route");
const canvasesRoute = await import("@/app/api/canvases/route");
const canvasPosts: unknown[] = [];

const HOME = "lane8-s2-home", NEW = "lane8-s2-refs", QUERY = "quiet editorial interiors", OP = "lane8-s2-place-op";
const scope = () => fixtureScope(HOME);
const store = () => getStore(scope());

// --- local fixtures for the two chosen sources -------------------------------------------------------------------
const inspoHit = (i: number) => ({ slug: `room-${i}`, title: `Inspo room ${i}`, tags: ["interior"], pageUrl: `https://inspo.lane8.example/rooms/${i}`, liveUrl: `https://inspo.lane8.example/rooms/${i}`, kind: "site" as const });
const awwwardsHit = (i: number) => ({ title: `Awwwards studio ${i}`, liveUrl: `https://live.lane8.example/studio/${i}`, pageUrl: `https://www.awwwards.com/sites/lane8-studio-${i}`, studio: "Studio", awards: ["SOTD"], tags: ["editorial"] });
const ASSET_HOSTS = new Set(["inspo.lane8.example", "live.lane8.example"]);
const failOnce = new Set<string>();
const remoteHits = new Map<string, number>();
/** Every fetch the stub refused, recorded before it throws, so a refusal some caller swallows still fails the test. */
const refused: string[] = [];
const png = (seed: number) => new Response(new Uint8Array(solidPng(16, 16, [seed % 256, (seed * 7) % 256, (seed * 13) % 256])), { status: 200, headers: { "content-type": "image/png" } });
const realFetch = globalThis.fetch;
const fetchStub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.hostname === "127.0.0.1") return realFetch(input as Request, init); // the test's own servers only
  if (!ASSET_HOSTS.has(url.hostname)) { refused.push(url.href); throw new Error(`test refused a network fetch to ${url.href}`); }
  remoteHits.set(url.href, (remoteHits.get(url.href) ?? 0) + 1);
  if (failOnce.delete(url.href)) return new Response("busy", { status: 503 });
  return png([...url.pathname].reduce((a, c) => a + c.charCodeAt(0), 0));
});

// --- the API the MCP server talks to; GET /api/items/:id can be busy once for an item saved from a given URL ---------
const itemBusyOnce = new Set<string>();
const sourceUrlOf = (id: string) => getStore(fixtureScope()).getItem(id)?.provenance.sourceUrl ?? null;
const routes: RouteEntry[] = [
  plainRoute(/^\/api\/agent\/research$/, {
    ...researchRoute,
    POST: async (req: Request) => { researchPosts.push(await req.clone().json().catch(() => null)); return researchRoute.POST(req); },
  }),
  // The agent's create_canvas lands here; each registration request is kept to compare with what is stored.
  plainRoute(/^\/api\/canvases$/, {
    ...canvasesRoute,
    POST: async (req: Request) => { canvasPosts.push(await req.clone().json().catch(() => null)); return canvasesRoute.POST(req); },
  }),
  idRoute(/^\/api\/items\/([^/]+)$/, {
    GET: (req, ctx) => ctx.params.then(({ id }) => {
      const url = sourceUrlOf(id);
      return url && itemBusyOnce.delete(url) ? Response.json({ error: "busy" }, { status: 503 }) : itemRoute.GET(req, ctx);
    }),
  }),
  plainRoute(/^\/api\/agent\/client-command$/, await import("@/app/api/agent/client-command/route")),
  plainRoute(/^\/api\/agent\/client-ack$/, clientAck),
  plainRoute(/^\/api\/agent\/undo$/, undoRoute),
];
const unknownRoutes: string[] = [];
let srv: Awaited<ReturnType<typeof startSyncHttpOwnPort>>;

const stopServer = async () => { if (srv) await bounded("the sync server to stop", SERVER_STOP_MS, () => srv.stop()); };
const removeFixtures = () => { for (const d of [dir, lib]) if (d) rmSync(d, { recursive: true, force: true }); dir = lib = ""; };
beforeAll(async () => {
  try {
    dir = tempStore("lane8-s2");
    lib = syntheticLibrary("s2");
    fixtureScope(HOME);
    // The API is on a port of its own, off the shared fixture ports, so every request it cannot route is this file's own.
    srv = await startSyncHttpOwnPort(dir, apiRouter(routes, unknownRoutes), { resolveItem: (id: string, s: never) => getStore(s).getItem(id) });
  } catch (e) {
    // Nothing has run yet, so nothing can still use what was made: it all goes before the failure is reported.
    await stopServer().catch(() => undefined);
    removeFixtures();
    throw e;
  }
});
// Every agent run this file starts, so a failure at any point still ends it and its two child processes.
const guard = runGuard(() => agentGlobals().runs.keys(), (run) => agentIdentity(dir)(run));
const settle = () => bounded("this file's agent jobs to settle", SETTLE_JOBS_MS, settleJobs);
// Each hook gets the time its whole cleanup may take, so a forced stop is never cut off by the hook timeout.
afterEach(async () => {
  try { await guard.stop(); } finally { await settle(); }
}, hookBudget(stopBudget(), SETTLE_JOBS_MS));
afterAll(async () => {
  let failure: unknown;
  try { await guard.stop(); await settle(); } catch (e) { failure = e; }
  vi.unstubAllGlobals();
  await stopServer();
  const left = guard.leftovers();
  if (left.length) throw new Error(`kept ${dir}: this file's agent processes ${left.join(", ")} still run`);
  removeFixtures();
  if (failure) throw failure;
}, hookBudget(stopBudget(), SETTLE_JOBS_MS, SERVER_STOP_MS));

function useFixtures() {
  vi.stubGlobal("fetch", fetchStub);
  vi.stubEnv("TWENTYFIRST_API_KEY", "");
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.searchInspo.mockReturnValue({ hits: Array.from({ length: 14 }, (_, i) => inspoHit(i)) });
  mocks.searchWebReferences.mockResolvedValue({ results: Array.from({ length: 12 }, (_, i) => awwwardsHit(i)) });
  mocks.searchComponents.mockResolvedValue({ mode: "results", query: "", results: [] });
}

async function browserAck(e: Extract<ChatEvent, { type: "client_command" }>) {
  await clientAck.POST(post("/api/agent/client-ack", { commandId: e.commandId, ok: true, result: { applied: e.command.type } }));
}
/** One agent turn on the home canvas, run to the end. */
async function turn(name: string, calls: [string, Record<string, unknown>][], conversationId?: string) {
  const { message, files } = writeScript(dir, name, { calls, hold: false });
  process.env.STASH_CLAUDE_BIN = scriptedCli(dir);
  const { run: tracked, started } = guard.track(files, () => chat.POST(post(`${srv.origin}/api/agent/chat`, {
    scope: { type: "canvas", canvasId: HOME }, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] }, message,
    ...(conversationId ? { conversationId } : {}),
  })));
  const res = await started;
  expect(res.status).toBe(200);
  const stream = (tracked.stream = chatStream(res, browserAck));
  const start = await stream.first("start");
  tracked.runId = start.runId;
  await stream.done;
  expect(refused).toEqual([]);
  expect(stream.events.at(-1)).toMatchObject({ type: "done" });
  return { start, events: stream.events, results: scriptResults(files) };
}

const canvasNodes = () => withFixtureDoc(srv.sync.hocuspocus, NEW, (d: Y.Doc) => ({
  items: listItemNodes(d).map((n) => ({ id: n.id, itemId: n.itemId, part: n.part ?? null, parentId: n.parentId ?? null })),
  sections: Object.keys(root(d, "sections").toJSON()),
}));
const researchItems = () => store().listItems().filter((i) => (i.provenance.sourceMeta as Record<string, unknown> | undefined)?.research !== undefined);

describe("lane 8 S2: 20 research results, 8 selected, placed on a new canvas, failed subset retried", () => {
  it("serves its API on a port of its own, so the unknown-route guard counts only this file's requests", () => {
    // Other files aim at the shared fixture ports (a WebSocket attempt there reaches a plain API as "GET /").
    expect(apiPortProblems(srv.origin, FIXTURE_PORTS)).toEqual([]);
  });
  it("keeps source choice and provenance end to end and retries only what failed, without duplicates", { timeout: 120_000 }, async () => {
    useFixtures();

    // Turn 1, search only: the agent asks for two named sources and 20 results.
    expect(store().listCanvases().map((c) => (c as { id: string }).id)).toEqual([HOME]);
    const search = await turn("s2-search", [["research_web", { query: QUERY, sources: ["inspo", "awwwards"], limit: 20 }]]);
    expect(search.results.map((r) => [r.name, r.isError])).toEqual([["research_web", false]]);
    const found = toolJson(search.results[0]!.text) as { results: unknown[]; warnings: string[]; sources: Record<string, unknown> };
    expect(found.results).toHaveLength(20);
    const results = found.results.map((r) => ResearchResultItemSchema.parse(r));
    expect(new Set(results.map((r) => r.source))).toEqual(new Set(["inspo", "awwwards"]));
    // Exactly the two chosen sources ran: none skipped, none failed, nothing else searched (21st and web stay out).
    expect(found.sources).toEqual({ requested: ["inspo", "awwwards"], searched: ["inspo", "awwwards"], skipped: [], failed: [] });
    expect(found.warnings).toEqual([]);
    expect([mocks.searchInspo.mock.calls.length, mocks.searchWebReferences.mock.calls.length]).toEqual([1, 1]);
    // Every result carries the whole provenance a save sends back: source, query, the page it was found on (an
    // Awwwards entry links its live site; an Inspo result is its own page), search time and the other chosen sources
    // that returned the same URL (none here: the two sources' URLs differ).
    for (const r of results) {
      expect(r.id).toBe(researchResultId(r.url));
      const pageUrl = r.source === "awwwards" ? expect.stringMatching(/^https:\/\/www\.awwwards\.com\/sites\/lane8-studio-\d+$/) : null;
      expect(r.provenance).toEqual({ source: r.source, query: QUERY, pageUrl, retrievedAt: expect.any(String), alsoFoundIn: [] });
    }
    expect(new Set(results.map((r) => r.url)).size).toBe(20);
    expect(mocks.searchComponents).not.toHaveBeenCalled();
    expect([...remoteHits.keys()]).toEqual([]); // searching fetched nothing remote

    // The person picks 8, from both sources. Two of their hosts are briefly unavailable.
    const picked = [0, 2, 5, 7, 9, 12, 15, 19].map((i) => results[i]!);
    expect(new Set(picked.map((r) => r.source)).size).toBe(2);
    failOnce.add(picked[1]!.url);
    failOnce.add(picked[6]!.url);
    const key = (i: number) => `pick-${i}`;
    // A save passes back its result's id and the provenance the result came with, whole and unchanged, as the grid
    // does: only a claim that names exactly one search the server ran (its retrievedAt included) is "matched", and only
    // "matched" is verified. A partial claim may be passed instead.
    const save = (r: (typeof picked)[number], claim: Record<string, unknown> = r.provenance) =>
      ["save_web_asset", { url: r.url, resultId: r.id, provenance: claim }] as [string, Record<string, unknown>];
    /** What a verified save records and answers: the search the server ran, whole, marked as matched. */
    const verifiedFrom = (r: (typeof picked)[number]) => ({
      resultId: r.id, source: r.source, query: QUERY, pageUrl: r.provenance.pageUrl, retrievedAt: r.provenance.retrievedAt,
      alsoFoundIn: r.provenance.alsoFoundIn, verified: true, evidence: "matched",
    });
    const researchOf = (id: string) => (store().getItem(id)!.provenance.sourceMeta as { research: unknown }).research;
    const saveBodies = () => researchPosts.filter((b) => b?.action === "save");

    // Turn 2: save the 8, make the canvas, place what saved (the third pick's item read is busy once), take the
    // tool's own retry for the failed placement, then re-send the whole placement as a careless agent would.
    itemBusyOnce.add(picked[2]!.url);
    const placeInput = {
      canvasId: NEW, operationId: OP, sectionName: "Research picks",
      items: { $each: picked.map((_, i) => ({ itemId: { $ref: `${i}.item.id` }, key: key(i) })), skipMissing: true },
    };
    const run1 = await turn("s2-save-place", [
      ...picked.map((r) => save(r)),
      ["create_canvas", { id: NEW, title: "Lane 8 research picks" }],
      ["place_assets", placeInput],
      ["place_assets", { $ref: "9.retry" }],
      ["place_assets", placeInput],
    ], search.start.conversationId);
    expect(run1.results.map((r) => [r.name, r.isError])).toEqual([
      ...picked.map((_, i) => ["save_web_asset", i === 1 || i === 6]),
      ["create_canvas", false], ["place_assets", false], ["place_assets", false], ["place_assets", false],
    ]);
    // Each save reached the route with exactly its result's id and provenance, as the search returned them.
    expect(saveBodies()).toEqual(picked.map((r) => ({ action: "save", url: r.url, resultId: r.id, provenance: r.provenance })));
    // A busy source is a refusal the agent may send again: the route says so, and the tool passes it on.
    for (const i of [1, 6]) {
      expect(JSON.parse(/\{[^{}]*\}$/.exec(stripFailureMarker(run1.results[i]!.text))![0])).toEqual({ status: 502, code: null, retryable: true, remoteStatus: 503 });
    }
    const savedIds = picked.map((_, i) => (run1.results[i]!.isError ? null : (toolJson(run1.results[i]!.text).item.id as string)));
    // The new canvas is stored under the id and title the agent asked for, registered by its own create_canvas
    // request. Checked before anything below opens the canvas: the sync test fixture's grant registers a missing
    // canvas (under its id as title), which would hide a missing registration.
    expect(toolJson(run1.results[8]!.text)).toEqual({ canvasId: NEW, title: "Lane 8 research picks" });
    expect(canvasPosts).toEqual([{ id: NEW, title: "Lane 8 research picks" }]);
    expect(store().listCanvases().map((c) => ({ ...(c as object) }))).toEqual([{ id: HOME, title: HOME }, { id: NEW, title: "Lane 8 research picks" }]);

    // Provenance survives the save: the result id, the chosen source, the query, the page, the search time, the other
    // sources, and the server's own check that the claim names exactly one search it ran. The tool answers the same.
    for (const [i, r] of picked.entries()) {
      if (!savedIds[i]) continue;
      expect((store().getItem(savedIds[i]!) as StashItem).provenance.sourceUrl).toBe(r.url);
      expect(researchOf(savedIds[i]!)).toEqual(verifiedFrom(r));
      expect(toolJson(run1.results[i]!.text)).toMatchObject({ deduplicated: false, provenance: verifiedFrom(r) });
    }

    const first = toolJson(run1.results[9]!.text);
    expect(first.counts).toEqual({ requested: 6, placed: 5, alreadyPlaced: 0, failed: 1 });
    expect(first.outcomes.find((o: { status: string }) => o.status === "failed")).toMatchObject({ itemId: savedIds[2], code: "item_unavailable", retryable: true });
    expect(first.retry).toMatchObject({ canvasId: NEW, operationId: OP, items: [expect.objectContaining({ itemId: savedIds[2], key: key(2) })] });
    const retried = toolJson(run1.results[10]!.text);
    expect(retried.counts).toEqual({ requested: 1, placed: 1, alreadyPlaced: 0, failed: 0 });
    const repeated = toolJson(run1.results[11]!.text);
    expect(repeated.counts).toEqual({ requested: 6, placed: 0, alreadyPlaced: 6, failed: 0 });
    const nodeOf = new Map<string, string>([...first.outcomes, ...retried.outcomes].filter((o: { status: string }) => o.status === "placed").map((o: { itemId: string; nodeId: string }) => [o.itemId, o.nodeId]));
    expect(repeated.outcomes.map((o: { itemId: string; nodeId: string }) => [o.itemId, o.nodeId])).toEqual(savedIds.filter(Boolean).map((id) => [id, nodeOf.get(id!)]));
    let canvas = await canvasNodes();
    expect(canvas.items).toHaveLength(6);
    expect(canvas.sections).toHaveLength(1);
    expect(new Set(canvas.items.map((n) => n.itemId))).toEqual(new Set(savedIds.filter(Boolean)));

    // Turn 3, a later retry turn in the same conversation: only the two failed saves are redone, one already saved
    // URL is sent again by mistake, and all three are placed under the same operation and keys. The redo of pick 1
    // carries a partial claim (source and query, no search time), as a careless agent might send.
    const again = [1, 6, 3];
    const partial = { source: picked[1]!.source, query: QUERY };
    const run2 = await turn("s2-retry", [
      ...again.map((i) => (i === 1 ? save(picked[i]!, partial) : save(picked[i]!))),
      ["place_assets", {
        canvasId: NEW, operationId: OP,
        items: again.map((i, n) => ({ itemId: { $ref: `${n}.item.id` }, key: key(i), parentId: first.sectionId })),
      }],
    ], search.start.conversationId);
    expect(run2.results.map((r) => [r.isError, r.isError ? r.text : ""])).toEqual([[false, ""], [false, ""], [false, ""], [false, ""]]);
    expect(toolJson(run2.results[2]!.text)).toMatchObject({ deduplicated: true, item: { id: savedIds[3] } });
    const last = toolJson(run2.results[3]!.text);
    expect(last.counts).toEqual({ requested: 3, placed: 2, alreadyPlaced: 1, failed: 0 });
    // The saved item of every pick, in pick order: six from turn 2, the two redone saves from turn 3.
    const itemOf = picked.map((_, i) => savedIds[i] ?? (toolJson(run2.results[again.indexOf(i)]!.text).item.id as string));
    expect(new Set(itemOf).size).toBe(8);
    // The partial claim reached the route as given, is kept as given and stays unverified ("insufficient": no search
    // time); the full one is verified; the repeat changed nothing and answers the provenance already recorded.
    expect(saveBodies().slice(picked.length)).toEqual([
      { action: "save", url: picked[1]!.url, resultId: picked[1]!.id, provenance: partial },
      { action: "save", url: picked[6]!.url, resultId: picked[6]!.id, provenance: picked[6]!.provenance },
      { action: "save", url: picked[3]!.url, resultId: picked[3]!.id, provenance: picked[3]!.provenance },
    ]);
    const insufficient = {
      resultId: picked[1]!.id, source: picked[1]!.source, query: QUERY, pageUrl: null, retrievedAt: null, alsoFoundIn: [], verified: false, evidence: "insufficient",
    };
    expect(researchOf(itemOf[1]!)).toEqual(insufficient);
    expect(toolJson(run2.results[0]!.text)).toMatchObject({ deduplicated: false, provenance: insufficient });
    expect(researchOf(itemOf[6]!)).toEqual(verifiedFrom(picked[6]!));
    expect(toolJson(run2.results[1]!.text)).toMatchObject({ deduplicated: false, provenance: verifiedFrom(picked[6]!) });
    expect(researchOf(itemOf[3]!)).toEqual(verifiedFrom(picked[3]!));
    expect(toolJson(run2.results[2]!.text)).toMatchObject({ provenance: verifiedFrom(picked[3]!) });
    const outcomes = last.outcomes as { itemId: string; nodeId: string; status: string }[];
    expect(outcomes.map((o) => [o.status, o.itemId])).toEqual([["placed", itemOf[1]], ["placed", itemOf[6]], ["already_placed", itemOf[3]]]);
    expect(outcomes[2]!.nodeId).toBe(nodeOf.get(itemOf[3]!));
    for (const o of outcomes.slice(0, 2)) nodeOf.set(o.itemId, o.nodeId);

    // Exactly one node per selected result: the canvas holds eight whole-item nodes whose ids are the ones the tool
    // reported, one for each of the eight saved items and none for anything else, all in the one section.
    canvas = await canvasNodes();
    expect(canvas.sections).toEqual([first.sectionId]);
    const byNode = (list: { id: string; itemId: string }[]) => [...list].map((n) => [n.id, n.itemId]).sort((a, b) => a[0]!.localeCompare(b[0]!));
    expect(byNode(canvas.items)).toEqual(byNode(itemOf.map((itemId) => ({ id: nodeOf.get(itemId)!, itemId }))));
    expect(canvas.items.map((n) => [n.part, n.parentId])).toEqual(Array.from({ length: 8 }, () => [null, first.sectionId]));
    // One library item per URL: the eight saved items are the research items, each from its pick's URL.
    const items = researchItems();
    expect(items.map((i) => i.id).sort()).toEqual([...itemOf].sort());
    for (const [i, r] of picked.entries()) expect(store().getItem(itemOf[i]!)?.provenance.sourceUrl).toBe(r.url);
    expect(new Set(items.map((i) => (i.provenance.sourceMeta as { research: { resultId: string } }).research.resultId))).toEqual(new Set(picked.map((r) => r.id)));
    // Each failing host was asked twice (failure, retry); every other picked URL once; nothing unpicked was fetched.
    expect([...remoteHits.keys()].sort()).toEqual(picked.map((r) => r.url).sort());
    for (const [i, r] of picked.entries()) expect(remoteHits.get(r.url)).toBe(i === 1 || i === 6 ? 2 : i === 3 ? 2 : 1);

    // Bad input is refused before anything runs, and sending it again would fail the same way: not retryable.
    const settled = { items: researchItems().map((i) => i.id).sort(), canvas: await canvasNodes() };
    const bad = await researchRoute.POST(post(`${srv.origin}/api/agent/research`, {
      action: "save", url: picked[0]!.url, resultId: picked[0]!.id, provenance: { ...picked[0]!.provenance, retrievedAt: "yesterday" },
    }));
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: "bad input", retryable: false });

    // Two refusals, each on its own cause, and each leaves everything exactly as it was (items, canvas, the person's
    // saves). The safety guard: an undo that cannot be whole writes nothing anywhere.
    type Refusal = { ok: boolean; undone: boolean; conflicts: { entity: string; id: string; code: string; message?: string }[] };
    const refusedUndo = async (runId: string) => {
      const res = await undoRoute.POST(post("/api/agent/undo", { runId }));
      expect(res.status).toBe(409);
      const body = (await res.json()) as Refusal;
      expect(body).toMatchObject({ ok: false, undone: false });
      return body.conflicts;
    };
    // 1. The populated canvas. Turn 2 created the new canvas, which now holds its eight item nodes and their section
    //    (two of the items placed by turn 3). Whose nodes those are cannot be told apart, so the creation is not undone,
    //    and with it nothing of turn 2: one conflict, on the canvas creation.
    expect(await refusedUndo(run1.start.runId)).toEqual([
      { entity: "change", id: `canvas:${NEW}`, code: "dependents_added", message: expect.stringContaining(`${NEW} holds 9 nodes`) },
    ]);
    expect({ items: researchItems().map((i) => i.id).sort(), canvas: await canvasNodes() }).toEqual(settled);
    expect(store().listCanvases().map((c) => (c as { id: string }).id)).toEqual([HOME, NEW]);

    // 2. A person's save, with no canvas creation in the way. Turn 3 created no canvas: it saved picks 1 and 6 and
    //    placed them. A person then saves pick 1's item to a board of their own. Undoing turn 3 would delete that item
    //    from under their save, so the whole undo is refused with an item conflict on exactly that item.
    const board = store().createBoard({ title: "Lane 8 person's board" }).id;
    store().addSaves(board, [itemOf[1]!]);
    const personal = store().listSaves(board);
    expect(personal.map((x) => x.itemId)).toEqual([itemOf[1]]);
    expect(await refusedUndo(run2.start.runId)).toEqual([expect.objectContaining({ entity: "item", id: itemOf[1], code: "dependents_added" })]);
    expect({ items: researchItems().map((i) => i.id).sort(), canvas: await canvasNodes() }).toEqual(settled);
    expect(store().listSaves(board)).toEqual(personal);
    // And turn 2 stays refused on its canvas, the person's save untouched.
    expect((await refusedUndo(run1.start.runId)).map((c) => [c.entity, c.id, c.code])).toEqual([["change", `canvas:${NEW}`, "dependents_added"]]);
    expect({ items: researchItems().map((i) => i.id).sort(), canvas: await canvasNodes() }).toEqual(settled);
    expect(store().listSaves(board)).toEqual(personal);
    expect(unknownRoutes).toEqual([]);
    expect(refused).toEqual([]);
  });
});
