// @vitest-environment node
// The agent's research tools against the real research route, end to end: research_web's result, passed whole to
// save_web_asset as the tool asks, reaches the route with its resultId and provenance, and the save comes back verified.
// A route that drops either field saves the item unverified, so this fails there (the #4 review of 407ff6a).
// Local fixtures only, as in research-sources.test.ts: DNS and fetch are stubbed and the search adapters mocked.
import { rmSync } from "node:fs";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { readConfig } from "@stash/agent/config";
import { TOOL_HANDLERS as H, UNTRUSTED_PREFIX, type ToolContext } from "@stash/agent/tools";
import { BASE, tempStore } from "../agent/server/helpers";

const dir = tempStore("research-tool-route");
const mocks = vi.hoisted(() => ({ lookup: vi.fn(), searchInspo: vi.fn(), searchWebReferences: vi.fn(), searchComponents: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("@/maker/web-refs/inspo", async (orig) => ({ ...(await orig<typeof import("@/maker/web-refs/inspo")>()), searchInspo: mocks.searchInspo }));
vi.mock("@/maker/web-refs/service", () => ({ searchWebReferences: mocks.searchWebReferences }));
vi.mock("@/inspo/twentyfirst", () => ({ searchComponents: mocks.searchComponents }));
const route = await import("@/app/api/agent/research/route");

const parse = (s: unknown) => { const t = String(s); expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true); return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)); };
/** A library-scope agent whose web API calls go to the route in process; every request body is kept. */
function agent(): { ctx: ToolContext; bodies: Record<string, unknown>[] } {
  const bodies: Record<string, unknown>[] = [];
  const config = readConfig({
    STASH_API: `${BASE}/api`, STASH_SYNC: "ws://127.0.0.1:5347", STASH_AGENT_NAME: "chat", STASH_AGENT_RUN: "r_" + "c".repeat(32),
    STASH_AGENT_SCOPE: JSON.stringify({ type: "library" }), STASH_AGENT_CONTEXT: JSON.stringify({ surface: "library", selectedNodeIds: [], itemIds: [] }),
  });
  const api: ToolContext["api"] = async (path, init) => {
    if (path !== "/agent/research") throw new Error(`unrouted API call ${path}`);
    bodies.push(JSON.parse(String(init?.body)));
    return route.POST(new Request(`${BASE}/api${path}`, { method: init?.method ?? "GET", headers: { "content-type": "application/json" }, body: init?.body }));
  };
  return { ctx: { config, api, budget: { generations: 0, removals: 0 } } as ToolContext, bodies };
}
function routeFetch(routes: Record<string, () => Response>) {
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const answer = routes[url];
    if (!answer) throw new Error(`unrouted fetch ${url}`);
    return answer();
  }));
}

beforeEach(() => {
  vi.stubEnv("TWENTYFIRST_API_KEY", "");
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.searchInspo.mockReturnValue({ hits: [] });
  mocks.searchWebReferences.mockResolvedValue({ results: [] });
  mocks.searchComponents.mockResolvedValue({ mode: "results", query: "", results: [] });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); for (const m of Object.values(mocks)) m.mockReset(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("save_web_asset sends a research result's resultId and whole provenance through the route, and the save comes back verified", async () => {
  const url = "https://tool-route.example/page";
  const ddg = `https://api.duckduckgo.com/?q=${encodeURIComponent("tool route page")}&format=json&no_html=1&skip_disambig=1`;
  routeFetch({
    [ddg]: () => Response.json({ Heading: "Tool route page", AbstractURL: url, AbstractText: "A page the agent found" }),
    [url]: () => new Response("<html><head><title>Tool route page</title></head><body><p>Found</p></body></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
  });
  const { ctx, bodies } = agent();
  const found = parse(await H.research_web(ctx, { query: "tool route page", sources: ["web"] } as never)).results.find((r: { url: string }) => r.url === url);
  expect(found.provenance).toMatchObject({ source: "web", query: "tool route page", alsoFoundIn: [] });

  const saved = parse(await H.save_web_asset(ctx, { url, resultId: found.id, provenance: found.provenance } as never));
  expect(bodies.at(-1)).toEqual({ action: "save", url, resultId: found.id, provenance: found.provenance });
  expect(saved.provenance).toEqual({ ...found.provenance, resultId: found.id, verified: true, evidence: "matched" });
  expect(saved.item.provenance.sourceMeta.research).toEqual(saved.provenance);
});
