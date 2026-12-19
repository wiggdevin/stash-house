// @vitest-environment node
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GenJobSchema, type ChatEvent } from "@stash/schema";
import { withFixtureDoc } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
import { FAKE, ndjson, post, startSyncHttp, tempStore } from "./helpers";

const dir = tempStore("e2e");
fixtureScope("e2e", "e2e-choice");
const { listItemNodes, root } = await import("@stash/doc");
const { getStore } = await import("@stash/data");
const chat = await import("@/app/api/agent/chat/route");
const generate = await import("@/app/api/generate/route");
const estimate = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { solidPng } = await import("@/agent-server/providers/mock");
const { runBody } = await import("@/agent-ui/run-body");

const NO_CLI = "/nonexistent/higgsfield-disabled-in-tests", PRICE = 0.75;
const fakeBin = join(dir, "fake-higgsfield.mjs"), fakeLog = join(dir, "fake-higgsfield.log");
writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2); appendFileSync(${JSON.stringify(fakeLog)}, JSON.stringify(args) + "\\n");
const flag = (n) => (args.find((a) => a.startsWith("--" + n + "=")) ?? "").slice(n.length + 3) || null;
const ok = args[2] === "gpt_image_2" && flag("resolution") === "4k" && flag("quality") === "low";
process.stdout.write(JSON.stringify(args[1] === "cost" ? { credits: ok ? ${PRICE} : 99 } : [{ status: "completed", result_url: "https://d1.cloudfront.net/r.png", credits: ok ? ${PRICE} : 99 }]));
`);
chmodSync(fakeBin, 0o755);
const calls = (): string[][] => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

let srv: Awaited<ReturnType<typeof startSyncHttp>>;
async function route(req: Request): Promise<Response | null> {
  const path = new URL(req.url).pathname;
  if (path === "/api/generate") return generate.POST(req);
  if (path === "/api/generate/estimate") return estimate.POST(req);
  const m = /^\/api\/generate\/([^/]+)$/.exec(path);
  return m ? jobRoute.GET(req, { params: Promise.resolve({ jobId: m[1]! }) }) : null;
}

beforeAll(async () => { srv = await startSyncHttp(dir, route, { resolveItem: (id: string, scope: never) => getStore(scope).getItem(id) }); }, 65_000);
afterAll(async () => { await settleJobs(); await srv.stop(); rmSync(dir, { recursive: true, force: true }); });

describe("chat -> MCP server -> sync and generate e2e", () => {
  it("writes as agent:chat, refuses direct generate_image, and completes image via owner Run on estimate card", { timeout: 30_000 }, async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("mcp");
    const events = await ndjson(await chat.POST(post(`${srv.origin}/api/agent/chat`, { scope: { type: "canvas", canvasId: "e2e" }, message: "make a lamp", context: { surface: "canvas" }, allowGeneration: true }))).rest();
    expect([events[0]!.type, events[1]!.type]).toEqual(["start", "tools"]);
    expect((events[1] as { tools: string[] }).tools).toContain("mcp__stash__place_item");
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Made a section and a lamp." });
    const results = events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results.map((r) => [r.name, r.ok])).toEqual([["create_section", true], ["generate_image", false], ["estimate_generation", true], ["get_canvas", true]]);
    expect(results[1]!.error).toMatch(/Run/);
    expect(events.filter((e) => e.type === "generation")).toEqual([]);

    const est = events.filter((e): e is Extract<ChatEvent, { type: "estimate" }> => e.type === "estimate");
    expect(est).toEqual([expect.objectContaining({ callId: "toolu_3", estimate: expect.objectContaining({ provider: "mock", credits: 1 }) })]);
    const request = est[0]!.request!, me = `agent:chat.${(events[0] as { conversationId: string }).conversationId}`;
    expect(request).toEqual({ mode: "generate", prompt: "a blue lamp", sources: [], canvas: { canvasId: "e2e" }, model: "mock-image-1", resolution: "1k" });

    const run = await generate.POST(post(`${srv.origin}/api/generate`, runBody(request, est[0]!.estimate)));
    expect(run.status).toBe(202);
    const { job } = (await run.json()) as { job: { itemId: string; requestedBy: string } };
    expect(job.requestedBy).not.toBe(me);
    await settleJobs();
    const { nodes, sections } = await withFixtureDoc(srv.sync.hocuspocus, "e2e", (doc) => ({ nodes: listItemNodes(doc), sections: [...root(doc, "sections").values()].map((s: { toJSON(): Record<string, unknown> }) => s.toJSON()) }));
    expect(sections).toEqual([expect.objectContaining({ name: "Ideas", createdBy: me })]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ itemId: job.itemId });
    expect([nodes[0]!.genStatus ?? null, nodes[0]!.cache?.cover]).toEqual([null, expect.stringMatching(/^\/media\/store\//)]);
  });

  it("forwards exact non-default Higgsfield estimate choice through owner Run to CLI and ledger", { timeout: 30_000 }, async () => {
    process.env.STASH_GEN_DAILY_CAP = "20"; process.env.STASH_HIGGSFIELD_BIN = fakeBin; process.env.STASH_GEN_PROVIDER = "higgsfield"; process.env.STASH_GEN_PAID_RUN = "1";
    try {
      process.env.STASH_CLAUDE_BIN = FAKE("estimate-choice");
      const events = await ndjson(await chat.POST(post(`${srv.origin}/api/agent/chat`, { scope: { type: "canvas", canvasId: "e2e-choice" }, message: "price a lamp", context: { surface: "canvas" } }))).rest();
      expect(events.at(-1)).toMatchObject({ type: "done", answer: "Priced a lamp." });
      const { estimate: est, request } = events.filter((e): e is Extract<ChatEvent, { type: "estimate" }> => e.type === "estimate")[0]!;
      expect(est).toMatchObject({ provider: "higgsfield", model: "gpt_image_2", resolution: "4k", quality: "low", credits: PRICE, allowed: true });
      expect(request).toMatchObject({ model: "gpt_image_2", resolution: "4k", quality: "low", canvas: { canvasId: "e2e-choice" } });
      const aspect = est.aspect as string, shared = ["gpt_image_2", "--prompt=a blue lamp", `--aspect_ratio=${aspect}`, "--resolution=4k", "--quality=low"];
      expect(calls()[0]).toEqual(["generate", "cost", ...shared, "--json"]);

      rmSync(fakeLog, { force: true });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])))));
      const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date())), before = spent(), body = runBody(request!, est)!;
      expect(body.approved).toEqual({ provider: "higgsfield", model: "gpt_image_2", resolution: "4k", quality: "low", aspect, sourceCount: 0, credits: PRICE, key: est.approvalKey });
      const run = await generate.POST(post(`${srv.origin}/api/generate`, body));
      expect(run.status).toBe(202);
      const { job: started } = (await run.json()) as { job: { id: string } };
      await settleJobs();
      expect(calls()).toEqual([["generate", "cost", ...shared, "--json"], ["generate", "create", ...shared, "--wait", "--wait-timeout", "5m", "--json"]]);
      const job = GenJobSchema.parse(((await (await jobRoute.GET(new Request(`${srv.origin}/api/generate/${started.id}`), { params: Promise.resolve({ jobId: started.id }) })).json()) as { job: unknown }).job);
      expect(job).toMatchObject({ status: "success", model: "gpt_image_2", resolution: "4k", quality: "low", credits: PRICE });
      expect(spent() - before).toBe(PRICE);
    } finally {
      await settleJobs(); process.env.STASH_GEN_PROVIDER = "mock"; delete process.env.STASH_GEN_PAID_RUN; process.env.STASH_HIGGSFIELD_BIN = NO_CLI; vi.unstubAllGlobals();
    }
  });
});
