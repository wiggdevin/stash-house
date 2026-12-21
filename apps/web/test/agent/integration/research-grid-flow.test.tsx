// @vitest-environment node
// Lane 8, scenario 2 (people path), on the Studio research grid from t3/research-visual-results-ui at
// 1f05d2c3374d8c794c8ea9eb9c744b5e0fe4cf8c (read only). A real agent turn (scripted fake CLI, real MCP server, real
// runner) searches two chosen sources. Its typed research payload streams through the real chat client, store and
// reducer into the real ChatPanel grid. From that grid a person places eight of the twenty results on a new canvas
// through the real routes and a real sync server; one failed save and one unconfirmed placement are retried without
// duplicates. A workspace change abandons a stale operation. The turn then reloads from the database with nothing
// searched or downloaded again, tampered rows are dropped on replay and an older summary-only turn stays inert.
// Page code never loads anything from outside the app: the chat has no image or src at all and every request the
// page makes is an app path. Search adapters, DNS and the files the server downloads are local fixtures.
// The page side runs on the same jsdom globals the jsdom environment installs (vitest's own jsdom setup), set up in a
// Node-transformed module so the shared server helpers, which find their files from import.meta.url, load as they do
// in every other server test.
import { AsyncLocalStorage } from "node:async_hooks";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/environments";
import type * as Y from "yjs";
import type { AgentContext, AgentScope, ChatEvent, ResearchResultItem, StashItem } from "@stash/schema";
import type { RouteEntry } from "./harness";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), searchInspo: vi.fn(), searchWebReferences: vi.fn(), searchComponents: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("@/maker/web-refs/inspo", async (orig) => ({ ...(await orig<typeof import("@/maker/web-refs/inspo")>()), searchInspo: mocks.searchInspo }));
vi.mock("@/maker/web-refs/service", () => ({ searchWebReferences: mocks.searchWebReferences }));
vi.mock("@/inspo/twentyfirst", () => ({ searchComponents: mocks.searchComponents }));

const { fixtureScope } = await import("../../fixture-store");
const { tempStore } = await import("../server/helpers");
const {
  agentIdentity, apiPortProblems, apiRouter, bounded, hookBudget, idRoute, paramRoute, plainRoute, runGuard, scriptedCli, scriptResults, SERVER_STOP_MS,
  SETTLE_JOBS_MS, startSyncHttpOwnPort, stopBudget, syntheticLibrary, toolJson, waitFor, writeScript,
} = await import("./harness");
const { withFixtureDoc, FIXTURE_PORTS } = await import("../../../../sync/test/fixture");

// This file's data folder and synthetic library: made by its beforeAll (so a run that filters out every test here makes
// neither) and removed by its afterAll, or at once when setup fails part way. Everything below that needs them, or
// needs the servers, the page globals or the page code, is set up there too, in the order it was always set up in.
let dir = "", lib = "";
// runChat refuses the claude-cli runner without USER (cloud shells leave it empty); the fake CLI ignores it.
process.env.USER ||= "lane8";

const { getIdentityStore, getStore } = await import("@stash/data");
const { ResearchResultItemSchema } = await import("@stash/schema");
const { listItemNodes } = await import("@stash/doc");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
// The agent run this file starts (through the page), so teardown can end it and its two child processes.
const guard = runGuard(() => agentGlobals().runs.keys(), (run) => agentIdentity(dir)(run));
const { solidPng } = await import("@/agent-server/providers/mock");

// --- the server side: real sync server and real route handlers ----------------------------------------------------
// Everything the server does runs inside `onServer`, so the fetch stub can tell the server's own downloads (fixture
// assets only) from requests the page makes (app paths only).
const onServer = new AsyncLocalStorage<true>();
let dispatch: (req: Request) => Promise<Response | null> = async () => null;
// The page is served from the app server's own origin, as in the app, and the sync server admits that origin as
// STASH_SYNC_ORIGINS does there (the list is filled in once the app server has its port). Both start before any page
// code loads, so the canvas client reads the sync address. The app server listens on a port of its own, off the shared
// fixture ports, so every request its router cannot match is this file's own.
const pageOrigins: string[] = [];
let srv: Awaited<ReturnType<typeof startSyncHttpOwnPort>> | undefined;
let PAGE_ORIGIN = "";
async function startServer() {
  srv = await startSyncHttpOwnPort(dir, (req) => onServer.run(true, () => dispatch(req)), {
    allowedOrigins: pageOrigins, resolveItem: (id: string, s: never) => getStore(s).getItem(id),
  });
  PAGE_ORIGIN = srv.origin;
  pageOrigins.push(PAGE_ORIGIN);
  process.env.NEXT_PUBLIC_STASH_SYNC_URL = process.env.STASH_SYNC_URL;
}
const server = () => srv!;

const itemBusyOnce = new Set<string>();
const sourceUrlOf = (id: string) => getStore(fixtureScope()).getItem(id)?.provenance.sourceUrl ?? null;
const unknownRoutes: string[] = [];
/** The app's routes, imported once the servers are up (as they always were). */
async function routeTable(): Promise<RouteEntry[]> {
  const itemRoute = await import("@/app/api/items/[id]/route");
  return [
    plainRoute(/^\/api\/agent\/chat$/, await import("@/app/api/agent/chat/route")),
    plainRoute(/^\/api\/agent\/research$/, await import("@/app/api/agent/research/route")),
    plainRoute(/^\/api\/agent\/conversations$/, await import("@/app/api/agent/conversations/route")),
    idRoute(/^\/api\/agent\/conversations\/([^/]+)$/, await import("@/app/api/agent/conversations/[id]/route")),
    plainRoute(/^\/api\/agent\/client-command$/, await import("@/app/api/agent/client-command/route")),
    plainRoute(/^\/api\/agent\/client-ack$/, await import("@/app/api/agent/client-ack/route")),
    plainRoute(/^\/api\/canvases$/, await import("@/app/api/canvases/route")),
    paramRoute(/^\/api\/canvases\/([^/]+)\/sync-grant$/, "canvasId", await import("@/app/api/canvases/[canvasId]/sync-grant/route")),
    // The item read the canvas client makes before placing can be busy once for an item saved from a given URL.
    idRoute(/^\/api\/items\/([^/]+)$/, {
      GET: (req, ctx) => ctx.params.then(({ id }) => {
        const url = sourceUrlOf(id);
        return url && itemBusyOnce.delete(url) ? Response.json({ error: "busy" }, { status: 503 }) : itemRoute.GET(req, ctx);
      }),
    }),
  ];
}

// --- fixtures for the two chosen sources and the files the server downloads when a result is saved -----------------
const QUERY = "quiet editorial interiors";
const inspoHit = (i: number) => ({ slug: `room-${i}`, title: `Inspo room ${i}`, tags: ["interior"], pageUrl: `https://inspo.lane8.example/rooms/${i}`, liveUrl: `https://inspo.lane8.example/rooms/${i}`, kind: "site" as const });
const awwwardsHit = (i: number) => ({ title: `Awwwards studio ${i}`, liveUrl: `https://live.lane8.example/studio/${i}`, pageUrl: `https://www.awwwards.com/sites/lane8-studio-${i}`, studio: `Studio ${i}`, awards: ["SOTD"], tags: ["editorial"] });
const ASSET_HOSTS = new Set(["inspo.lane8.example", "live.lane8.example"]);
const remoteHits = new Map<string, number>(), failOnce = new Set<string>();
/** Every server fetch the stub refused, recorded before it throws, so a refusal some caller swallows still fails. */
const serverRefused: string[] = [];
const holds = new Map<string, { reached: boolean; release: () => void; gate: Promise<void> }>();
const png = (seed: number) => new Response(new Uint8Array(solidPng(16, 16, [seed % 256, (seed * 7) % 256, (seed * 13) % 256])), { status: 200, headers: { "content-type": "image/png" } });

async function serverFetch(url: URL): Promise<Response> {
  if (!ASSET_HOSTS.has(url.hostname)) { serverRefused.push(url.href); throw new Error(`test refused a server fetch to ${url.href}`); }
  remoteHits.set(url.href, (remoteHits.get(url.href) ?? 0) + 1);
  const hold = holds.get(url.href);
  if (hold) { holds.delete(url.href); hold.reached = true; await hold.gate; }
  if (failOnce.delete(url.href)) return new Response("busy", { status: 503 });
  return png([...url.pathname].reduce((a, c) => a + c.charCodeAt(0), 0));
}

// Every request page code makes, and any that was not an app path (there must be none).
const page: { method: string; url: string; body: unknown }[] = [];
const pageViolations: string[] = [];
const aborted = () => new DOMException("The operation was aborted.", "AbortError");
function abortable<T>(p: Promise<T>, signal: AbortSignal | null | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(aborted());
    signal.addEventListener("abort", stop, { once: true });
    p.then((v) => { signal.removeEventListener("abort", stop); resolve(v); }, (e) => { signal.removeEventListener("abort", stop); reject(e); });
  });
}
async function pageFetch(href: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  page.push({ method, url: href, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
  if (!href.startsWith("/") || href.startsWith("//")) { pageViolations.push(href); throw new TypeError(`the page may only call the app, not ${href}`); }
  // The page's abort signal belongs to the DOM; the request reaches the server with the headers a browser sends to
  // its own origin, so the server's same-origin checks run as they do for a tab.
  const { signal, headers, ...rest } = init ?? {};
  const url = new URL(href, PAGE_ORIGIN), sent = new Headers(headers);
  sent.set("host", url.host);
  sent.set("sec-fetch-site", "same-origin");
  if (method !== "GET" && method !== "HEAD") sent.set("origin", PAGE_ORIGIN);
  const req = new Request(url.href, { ...rest, headers: sent });
  const res = onServer.run(true, () => dispatch(req)).then((r) => r ?? Response.json({ error: "not found" }, { status: 404 }));
  return abortable(res, signal);
}
function stubFixtures() {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return onServer.getStore() ? serverFetch(new URL(href)) : pageFetch(href, init);
  }));
  vi.stubEnv("TWENTYFIRST_API_KEY", "");
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.searchInspo.mockReturnValue({ hits: Array.from({ length: 14 }, (_, i) => inspoHit(i)) });
  mocks.searchWebReferences.mockResolvedValue({ results: Array.from({ length: 12 }, (_, i) => awwwardsHit(i)) });
  mocks.searchComponents.mockResolvedValue({ mode: "results", query: "", results: [] });
}
// The page: vitest's own jsdom setup on these globals, after the server side is up; removed again after the test.
let dom: Awaited<ReturnType<typeof builtinEnvironments.jsdom.setup>> | undefined;
// Under these globals neither jsdom's WebSocket nor Node's can open: both build their events from the global Event,
// which is now jsdom's, and dispatch them on Node's EventTarget. The page's canvas client gets the sync server's own
// WebSocket client (apps/sync's declared ws dependency, no new one) and, like a browser tab, sends the page origin.
type SocketClass = new (url: string | URL, protocols: string | string[] | undefined, options: { origin: string }) => object;
const SyncSocket = createRequire(new URL("../../../../sync/package.json", import.meta.url))("ws") as SocketClass;
class PageSocket extends SyncSocket {
  constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols, { origin: PAGE_ORIGIN }); }
}
async function startPage() {
  dom = await builtinEnvironments.jsdom.setup(globalThis, { jsdom: { url: `${PAGE_ORIGIN}/` } });
  globalThis.WebSocket = PageSocket as unknown as typeof WebSocket;
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
}

// --- the page: the real chat store, reducer and turn view, as ChatPanel renders them -------------------------------
// Page code loads only once the page globals and the sync address exist (see beforeAll).
type Rtl = typeof import("@testing-library/react");
type Query = typeof import("@tanstack/react-query");
type ChatStore = typeof import("@/agent-ui/store");
let QueryClient!: Query["QueryClient"], QueryClientProvider!: Query["QueryClientProvider"];
let act!: Rtl["act"], cleanup!: Rtl["cleanup"], fireEvent!: Rtl["fireEvent"], render!: Rtl["render"], screen!: Rtl["screen"], within!: Rtl["within"];
let rtlWaitFor!: Rtl["waitFor"];
let __resetAgentStores!: ChatStore["__resetAgentStores"], getSession!: ChatStore["getSession"], openThread!: ChatStore["openThread"];
let sendChat!: ChatStore["sendChat"], useChatSession!: ChatStore["useChatSession"];
let TurnView!: typeof import("@/agent-ui/ChatPanel")["TurnView"];
async function loadPage() {
  ({ QueryClient, QueryClientProvider } = await import("@tanstack/react-query"));
  ({ act, cleanup, fireEvent, render, screen, within, waitFor: rtlWaitFor } = await import("@testing-library/react"));
  ({ __resetAgentStores, getSession, openThread, sendChat, useChatSession } = await import("@/agent-ui/store"));
  ({ TurnView } = await import("@/agent-ui/ChatPanel"));
}
/** Unmounts the page and removes its globals and every stub, once; safe when setup stopped part way. */
function stopPage() {
  if (dom) { cleanup?.(); dom.teardown(globalThis); dom = undefined; }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}
const stopServer = async () => { if (srv) await bounded("the sync server to stop", SERVER_STOP_MS, () => srv!.stop()); };
const removeFixtures = () => { for (const d of [dir, lib]) if (d) rmSync(d, { recursive: true, force: true }); dir = lib = ""; };
beforeAll(async () => {
  try {
    dir = tempStore("lane8-grid");
    lib = syntheticLibrary("grid");
    // The servers first (the sync server holds a shared fixture port), then the routes and stubs, then the page.
    await startServer();
    dispatch = apiRouter(await routeTable(), unknownRoutes);
    stubFixtures();
    await startPage();
    await loadPage();
  } catch (e) {
    // Nothing has run yet, so nothing can still use what was made: it all goes before the failure is reported.
    stopPage();
    await stopServer().catch(() => undefined);
    removeFixtures();
    throw e;
  }
}, 65_000);
const LIBRARY: AgentScope = { type: "library" };
const CTX: AgentContext = { surface: "library", selectedNodeIds: [], itemIds: [] };
function Thread() {
  const s = useChatSession(LIBRARY);
  return <div data-testid="lane8-thread">{s.turns.map((t) => <TurnView key={t.id} turn={t} />)}</div>;
}
function showThread() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><Thread /></QueryClientProvider>);
}
async function reopen(conversationId: string) {
  cleanup();
  __resetAgentStores();
  const view = showThread();
  await act(async () => { expect(await openThread(LIBRARY, conversationId)).toBe("opened"); });
  return view;
}

const grid = () => screen.getByRole("region", { name: "Web research results" });
const button = (name: string) => within(grid()).getByRole("button", { name }) as HTMLButtonElement;
const click = (name: string) => fireEvent.click(button(name));
const selectButtons = () => within(grid()).getAllByRole("button", { name: /^Select \d+\. / });
const card = (r: ResearchResultItem) => within(grid()).getByRole("link", { name: `Open source for ${r.title}` }).closest("li")!;
const domainOf = (url: string) => new URL(url).hostname.replace(/^www\./, "");
const store = () => getStore(fixtureScope());
const researchItems = () => store().listItems().filter((i: StashItem) => (i.provenance.sourceMeta as Record<string, unknown> | undefined)?.research !== undefined);
const researchMeta = (i: StashItem) => (i.provenance.sourceMeta as { research: Record<string, unknown> }).research;
const canvasNodes = (canvasId: string) => withFixtureDoc(server().sync.hocuspocus, canvasId, (d: Y.Doc) => listItemNodes(d).map((n) => ({ id: n.id, itemId: n.itemId, part: n.part ?? null })));
const since = (n: number) => page.slice(n).map((r) => `${r.method} ${r.url}`);

/** Nothing in the document can load media: no image, frame, media element, src, srcset or CSS url(). */
function expectNoRemoteLoads() {
  expect(document.querySelector("img, picture, source, video, audio, iframe, object, embed, link[rel=preload], [src], [srcset], [poster]")).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/url\(/);
  expect(pageViolations).toEqual([]);
  expect(serverRefused).toEqual([]);
}
/** The text fallback and the explicit source link of one card. */
function expectCard(r: ResearchResultItem, n: number) {
  const li = card(r);
  expect(within(li).getByRole("button", { name: `Select ${n}. ${r.title}` })).toBeTruthy();
  expect(within(li).getByText(r.snippet!)).toBeTruthy();
  const link = within(li).getByRole("link", { name: `Open source for ${r.title}` });
  expect(link.getAttribute("href")).toBe(r.url);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")?.split(" ")).toEqual(expect.arrayContaining(["noopener", "noreferrer"]));
  expect(link.textContent).toContain(`${domainOf(r.url)} · ${r.source}`);
}

// The hook gets the time its whole cleanup may take, so a forced stop is never cut off by the hook timeout.
afterAll(async () => {
  let failure: unknown;
  try { await guard.stop(); await bounded("this file's agent jobs to settle", SETTLE_JOBS_MS, settleJobs); } catch (e) { failure = e; }
  stopPage();
  await stopServer();
  // The fixtures go only once no CLI or MCP server of this file can still read or write them.
  const left = guard.leftovers();
  if (left.length) throw new Error(`kept ${dir}: this file's agent processes ${left.join(", ")} still run`);
  removeFixtures();
  if (failure) throw failure;
}, hookBudget(stopBudget(), SETTLE_JOBS_MS, SERVER_STOP_MS));

describe("lane 8 S2 on the research grid: live, placed, retried, isolated, reloaded and replayed", () => {
  it("serves its app on a port of its own, so the unknown-route guard counts only this file's requests", () => {
    expect(apiPortProblems(server().origin, FIXTURE_PORTS)).toEqual([]);
  });
  it("renders the real research event as a grid and places eight of twenty with only the failed subset retried", { timeout: 120_000 }, async () => {
    // 1. The agent searches two named sources. The page renders the typed payload from the live stream.
    const { message, files } = writeScript(dir, "grid-search", { calls: [["research_web", { query: QUERY, sources: ["inspo", "awwwards"], limit: 20 }]], hold: false, answer: "Here are twenty references." });
    process.env.STASH_CLAUDE_BIN = scriptedCli(dir);
    __resetAgentStores();
    showThread();
    let end: string | undefined;
    // The guard starts the turn itself, so it tracks the run from before its request exists until the run is over.
    await act(async () => { end = await guard.track(files, () => sendChat(LIBRARY, message, CTX)).started; });
    expect(end).toBe("ended");
    const tool = scriptResults(files);
    expect(tool.map((t) => [t.name, t.isError])).toEqual([["research_web", false]]);
    const results = (toolJson(tool[0]!.text) as { results: unknown[] }).results.map((r) => ResearchResultItemSchema.parse(r));
    expect(results).toHaveLength(20);
    expect(new Set(results.map((r) => r.source))).toEqual(new Set(["inspo", "awwwards"]));
    const turn = getSession(LIBRARY).turns.at(-1)!;
    expect(turn).toMatchObject({ role: "assistant", status: "done" });
    const conversationId = getSession(LIBRARY).conversationId!;
    expect(conversationId).toMatch(/^c_[0-9a-f]{32}$/);
    // The grid shows exactly what the tool returned, in order: a number, the title, a text preview and the source.
    const live = await screen.findByRole("region", { name: "Web research results" });
    expect(live).toBeTruthy();
    expect(selectButtons().map((b) => b.getAttribute("aria-label"))).toEqual(results.map((r, i) => `Select ${i + 1}. ${r.title}`));
    results.forEach((r, i) => expectCard(r, i + 1));
    expect(within(grid()).getByText("0 selected")).toBeTruthy();
    expect([button("Save").disabled, button("Save to board").disabled, button("Place selected").disabled]).toEqual([true, true, true]);
    // Searching downloaded nothing and the page asked only the app.
    expect(remoteHits.size).toBe(0);
    expect(page.filter((r) => r.url.includes("/agent/research"))).toEqual([]);
    expectNoRemoteLoads();

    // 2. Workspace isolation: a Place started here, then the page moves to another workspace mid-save. The stale
    //    operation is abandoned: no canvas is made, nothing is sent to either workspace's canvas, the selection goes.
    const PICKS = [0, 2, 5, 7, 9, 12, 15, 19], picked = PICKS.map((i) => results[i]!), A = picked[0]!;
    let release!: () => void;
    const hold = { reached: false, release: () => release(), gate: new Promise<void>((r) => { release = r; }) };
    holds.set(A.url, hold);
    fireEvent.click(button(`Select 1. ${A.title}`));
    click("Place selected");
    await waitFor("the first save to reach the server's download", () => hold.reached);
    expect(within(grid()).getByText("Working…")).toBeTruthy();
    const mark = page.length;
    window.history.replaceState({}, "", "/w/lane8-other/");
    hold.release();
    await waitFor("the held save to land in the library", () => researchItems().some((i) => i.provenance.sourceUrl === A.url));
    // The page drops the stale operation once the save answers: wait for that reset in the DOM, not for a set time.
    await rtlWaitFor(() => {
      expect(within(grid()).queryByText("Working…")).toBeNull();
      expect(within(grid()).getByText("0 selected")).toBeTruthy();
    });
    expect(within(grid()).queryByText("Placed")).toBeNull();
    expect(since(mark)).toEqual([]);
    expect(page.filter((r) => r.url.startsWith("/api/w/") || r.url.startsWith("/api/canvases"))).toEqual([]);
    expect(store().listCanvases()).toEqual([]);
    window.history.replaceState({}, "", "/");
    await act(async () => { fireEvent(window, new PopStateEvent("popstate")); });
    expect(within(grid()).getByText("0 selected")).toBeTruthy();

    // 3. Eight of twenty, placed on a new canvas. One download fails once (save failed) and one item read is busy
    //    once while placing (placement unconfirmed). Retry sends only those two, to the same canvas and receipt.
    failOnce.add(picked[1]!.url);
    itemBusyOnce.add(picked[6]!.url);
    for (const r of picked) fireEvent.click(button(`Select ${results.indexOf(r) + 1}. ${r.title}`));
    expect(within(grid()).getByText("8 selected")).toBeTruthy();
    expect(within(grid()).getByText("Save to your library and place on a new canvas.")).toBeTruthy();
    const beforePlace = page.length;
    click("Place selected");
    await within(grid()).findByText("6 of 8 placed · 2 failed", {}, { timeout: 30_000 });
    expect(within(card(picked[1]!)).getByText("Save failed")).toBeTruthy();
    expect(within(card(picked[6]!)).getByText("Placement unconfirmed")).toBeTruthy();
    const canvases = store().listCanvases() as { id: string; title: string }[];
    expect(canvases.map((c) => c.title)).toEqual(["Web references"]);
    const canvasId = canvases[0]!.id;
    expect(within(grid()).getByRole("link", { name: "Open canvas" }).getAttribute("href")).toBe(`/canvas/${canvasId}`);
    const firstNodes = await canvasNodes(canvasId);
    expect(firstNodes).toHaveLength(6);

    click("Retry failed");
    await within(grid()).findByText("2 of 2 placed", {}, { timeout: 30_000 });
    expect(button("Place selected").disabled).toBe(true);
    for (const r of picked) expect(within(card(r)).getByText("Placed")).toBeTruthy();

    // Exactly one library item per selected URL, each with the result's provenance, and one node per item. The page
    // sent each result's whole provenance, so the server matched it to the search it ran: verified.
    const items = researchItems();
    expect(items.map((i) => i.provenance.sourceUrl).sort()).toEqual(picked.map((r) => r.url).sort());
    for (const r of picked) {
      const item = items.find((i) => i.provenance.sourceUrl === r.url)!;
      expect(researchMeta(item)).toEqual({
        resultId: r.id, source: r.source, query: QUERY, pageUrl: r.provenance.pageUrl, retrievedAt: r.provenance.retrievedAt,
        alsoFoundIn: r.provenance.alsoFoundIn, verified: true, evidence: "matched",
      });
    }
    const nodes = await canvasNodes(canvasId);
    // One whole-item node for each of the eight saved items, and for nothing else.
    expect(nodes.map((n) => n.itemId).sort()).toEqual(items.map((i) => i.id).sort());
    expect(new Set(nodes.map((n) => n.id)).size).toBe(8);
    expect(nodes.every((n) => n.part === null)).toBe(true);
    // The first attempt's nodes stay as they were; the retry only added the two that were missing.
    const byId = (list: { id: string }[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));
    expect(byId(nodes.filter((n) => firstNodes.some((f) => f.id === n.id)))).toEqual(byId(firstNodes));
    expect(store().listCanvases()).toHaveLength(1);
    // The page sent one canvas registration, saved each selected result, and retried only the failed save.
    const placeRequests = page.slice(beforePlace);
    expect(placeRequests.filter((r) => r.method === "POST" && r.url === "/api/canvases")).toHaveLength(1);
    const saves = placeRequests.filter((r) => r.url === "/api/agent/research").map((r) => r.body as { action: string; url: string; resultId: string; provenance: unknown });
    expect(saves.map((s) => s.url)).toEqual([...picked.map((r) => r.url), picked[1]!.url]);
    // Each save sends the result's id and its provenance whole and unchanged, search time and other sources included.
    for (const s of saves) {
      const r = picked.find((p) => p.url === s.url)!;
      expect(s).toMatchObject({ action: "save", resultId: r.id });
      expect(s.provenance).toEqual(r.provenance);
      expect(r.provenance).toEqual(expect.objectContaining({ retrievedAt: expect.any(String), alsoFoundIn: expect.any(Array) }));
    }
    // The server downloaded only selected results: never one that was not picked.
    expect([...remoteHits.keys()].sort()).toEqual(picked.map((r) => r.url).sort());
    expect(remoteHits.get(picked[1]!.url)).toBe(2);
    expectNoRemoteLoads();

    // 4. Persisted reload: the same turn comes back from the database. Nothing is searched or downloaded again.
    const hitsBefore = [...remoteHits.values()].reduce((a, b) => a + b, 0), atReload = page.length;
    await reopen(conversationId);
    await screen.findByRole("region", { name: "Web research results" });
    expect(selectButtons().map((b) => b.getAttribute("aria-label"))).toEqual(results.map((r, i) => `Select ${i + 1}. ${r.title}`));
    results.forEach((r, i) => expectCard(r, i + 1));
    expect(within(grid()).getByText("0 selected")).toBeTruthy();
    expect(since(atReload).filter((r) => !r.startsWith("GET /api/agent/conversations"))).toEqual([]);
    expect([...remoteHits.values()].reduce((a, b) => a + b, 0)).toBe(hitsBefore);
    expectNoRemoteLoads();
    // A replayed result can still be saved; the library keeps one item per URL.
    const again = picked[2]!;
    fireEvent.click(button(`Select ${results.indexOf(again) + 1}. ${again.title}`));
    click("Save");
    await within(grid()).findByText("1 of 1 saved");
    const replayed = page.filter((r) => r.url === "/api/agent/research").at(-1)!;
    expect(replayed).toMatchObject({ method: "POST", body: { action: "save", url: again.url, resultId: again.id } });
    expect((replayed.body as { provenance: unknown }).provenance).toEqual(again.provenance);
    expect(researchItems()).toHaveLength(8);

    // 5. Replay of a tampered stored payload: invalid, unsafe and repeated rows are dropped, valid rows keep their
    //    order, and an image URL that rides on a valid row is never loaded.
    const reply = agentStore(fixtureScope()).listMessages(conversationId).find((m) => m.role === "assistant")!;
    const r0 = results[0]!, r1 = results[1]!, rid = (n: number) => `rr_${n.toString(16).padStart(16, "0")}`;
    const tampered = reply.events.map((e: ChatEvent) => e.type !== "tool_result" || e.name !== "research_web" ? e : {
      ...e,
      research: {
        warnings: ["One source answered slowly; some results may be missing."],
        results: [
          { ...r0, id: "rr_not-hex", url: "https://inspo.lane8.example/forged" },
          { ...r0, id: rid(0xa1), url: "javascript:alert(1)", title: "Script link" },
          ...results.map((r, i) => ({ ...r, imageUrl: `https://images.lane8.example/preview-${i}.png` })),
          { ...r0, id: rid(0xa2), url: "http://insecure.lane8.example/page", title: "Insecure page" },
          { ...r0, id: rid(0xa3), url: "https://someone:secret@inspo.lane8.example/rooms/0", title: "Credentialed page" },
          { ...r0, id: rid(0xa4), title: "Repeated first result" },
          { ...r1, id: rid(0xa5), title: "Unknown source", provenance: { ...r1.provenance, source: "elsewhere" } },
          { title: 42 },
        ],
      },
    });
    getIdentityStore().db.prepare("UPDATE agent_messages SET events = ? WHERE id = ?").run(JSON.stringify(tampered), reply.id);
    const atTamper = page.length;
    await reopen(conversationId);
    await screen.findByRole("region", { name: "Web research results" });
    expect(selectButtons().map((b) => b.getAttribute("aria-label"))).toEqual(results.map((r, i) => `Select ${i + 1}. ${r.title}`));
    expect(within(grid()).getByText("One source answered slowly; some results may be missing.")).toBeTruthy();
    for (const gone of ["Script link", "Insecure page", "Credentialed page", "Repeated first result", "Unknown source"]) expect(screen.queryByText(gone)).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/images\.lane8\.example|javascript:|secret|forged/);
    expect(since(atTamper).filter((r) => !r.startsWith("GET /api/agent/conversations"))).toEqual([]);
    expectNoRemoteLoads();

    // 6. An older turn that stored only a summary shows its tool line, no grid, and is never searched again.
    const older = agentStore(fixtureScope()).createConversation("library", "Older research");
    agentStore(fixtureScope()).appendMessage({ conversationId: older.id, role: "user", text: "find quiet interiors", context: CTX });
    agentStore(fixtureScope()).appendMessage({
      conversationId: older.id, role: "assistant", text: "Found twenty references.", context: null, events: [
        { type: "tool_call", callId: "old-search", name: "research_web", input: { query: QUERY } },
        { type: "tool_result", callId: "old-search", name: "research_web", ok: true, summary: "20 web results", error: null },
        { type: "text", text: "Found twenty references." },
        { type: "done", conversationId: older.id, answer: "Found twenty references." },
      ],
    });
    const atOlder = page.length;
    await reopen(older.id);
    await screen.findAllByText("Found twenty references.");
    expect(screen.getAllByTestId("agent-tool-line").map((l) => l.textContent).join(" ")).toContain("20 web results");
    expect(screen.queryByRole("region", { name: "Web research results" })).toBeNull();
    expect(since(atOlder).filter((r) => !r.startsWith("GET /api/agent/conversations"))).toEqual([]);
    expectNoRemoteLoads();

    expect(unknownRoutes).toEqual([]);
  });
});
