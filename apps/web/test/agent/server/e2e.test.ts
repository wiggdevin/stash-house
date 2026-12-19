import { startTestSync, withFixtureDoc, fixtureGrant, reserveTestPort } from "../../../../sync/test/fixture";
import { fixtureScope } from "../../fixture-store";
// @vitest-environment node
/**
 * End to end without a model: POST /api/agent/chat spawns a fake claude (fake-claude/mcp.mjs) that starts the real
 * stash MCP server from --mcp-config. The MCP server joins a real sync server as a Node peer (no Origin header) and
 * calls the web API over loopback HTTP, which here is a small node:http bridge to the route handlers.
 */
import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GenJobSchema, type ChatEvent } from "@stash/schema";
import { FAKE, ndjson, tempStore } from "./helpers";

const dir = tempStore("e2e");
// 1E: a chat to a canvas is refused unless the canvas is registered (open mode too).
(await import("../../fixture-store")).fixtureScope("e2e", "e2e-choice");
const { listItemNodes, root } = await import("@stash/doc");
const { getStore } = await import("@stash/data");
const { startSyncServer, withDoc } = await import("../../../../sync/src/server");
const chat = await import("@/app/api/agent/chat/route");
const generate = await import("@/app/api/generate/route");
const estimate = await import("@/app/api/generate/estimate/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { settleJobs, agentStore } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { solidPng } = await import("@/agent-server/providers/mock");
const { runBody } = await import("@/agent-ui/run-body");

/** The vitest setting for STASH_HIGGSFIELD_BIN: a path that does not exist, so no test can reach the real CLI. */
const NO_CLI = "/nonexistent/higgsfield-disabled-in-tests";
const fakeBin = join(dir, "fake-higgsfield.mjs");
const fakeLog = join(dir, "fake-higgsfield.log");
/** The saved price for gpt_image_2 at 4k, low (fixtures/higgsfield-ref-price-matrix.json). */
const PRICE = 0.75;

// The CLI runs with a PATH/HOME-only environment, so the fake reads its paths from its own text, not from settings.
writeFileSync(
  fakeBin,
  `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(fakeLog)}, JSON.stringify(args) + "\\n");
const flag = (name) => (args.find((a) => a.startsWith("--" + name + "=")) ?? "").slice(name.length + 3) || null;
const priced = args[2] === "gpt_image_2" && flag("resolution") === "4k" && flag("quality") === "low";
if (args[1] === "cost") process.stdout.write(JSON.stringify({ credits: priced ? ${PRICE} : 99 }));
else process.stdout.write(JSON.stringify([{ status: "completed", result_url: "https://d1.cloudfront.net/r.png", credits: priced ? ${PRICE} : 99 }]));
`,
);
chmodSync(fakeBin, 0o755);
const calls = (): string[][] => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

let sync: Awaited<ReturnType<typeof startSyncServer>>;
let http: Server;
let origin = "";

let httpLease:Awaited<ReturnType<typeof reserveTestPort>>;
async function route(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (/^\/api\/canvases\/[^/]+\/sync-grant$/.test(path)) {const g=fixtureGrant(path.split("/")[3]!);return Response.json({token:g.token,documentName:g.name,expiresAt:g.expiresAt});}
  if (path === "/api/generate") return generate.POST(req);
  if (path === "/api/generate/estimate") return estimate.POST(req);
  const m = /^\/api\/generate\/([^/]+)$/.exec(path);
  if (m) return jobRoute.GET(req, { params: Promise.resolve({ jobId: m[1]! }) });
  return Response.json({ error: "not found" }, { status: 404 });
}

beforeAll(async () => {
  // These canvas fixtures only use generated items; do not load a third-party library to resolve them.
  sync = await startTestSync({ dbPath: join(dir, "canvas.db"), resolveItem: (id, scope) => getStore(scope).getItem(id) });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const r = await route(new Request(`${origin}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }));
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  httpLease=await reserveTestPort();
  await new Promise<void>((r) => http.listen(httpLease.port, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
},65000); // Allow bounded isolated-port acquisition.

afterAll(async () => {
  await settleJobs();
  await new Promise((r) => http.close(r));
  httpLease?.release();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("chat -> MCP server -> sync and generate", () => {
  // Neon review BLOCK 2: the agent cannot start a generation (even when the body asks); its estimate card's Run does.
  it("writes to the canvas as agent:chat; generate_image is refused, and Run on the estimate completes the image in place", { timeout: 30_000 }, async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("mcp");
    const res = await chat.POST(
      new Request(`${origin}/api/agent/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scope: { type: "canvas", canvasId: "e2e" }, message: "make a lamp", context: { surface: "canvas" }, allowGeneration: true }),
      }),
    );
    const events = await ndjson(res).rest();
    const types = events.map((e) => e.type);
    expect(types[0]).toBe("start");
    expect(types[1]).toBe("tools");
    expect((events[1] as { tools: string[] }).tools).toContain("mcp__stash__place_item");
    expect(events.at(-1)).toMatchObject({ type: "done", answer: "Made a section and a lamp." });
    const results = events.filter((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result");
    expect(results.map((r) => [r.name, r.ok])).toEqual([["create_section", true], ["generate_image", false], ["estimate_generation", true], ["get_canvas", true]]);
    expect(results[1]!.error).toMatch(/Run/);
    expect(events.filter((e) => e.type === "generation")).toEqual([]);
    // The estimate belongs to the estimate_generation call and carries the request it priced, placed on this canvas.
    const ests = events.filter((e): e is Extract<ChatEvent, { type: "estimate" }> => e.type === "estimate");
    expect(ests).toEqual([expect.objectContaining({ callId: "toolu_3", estimate: expect.objectContaining({ provider: "mock", credits: 1 }) })]);
    const request = ests[0]!.request!;
    // The card carries the resolved choice (G-A3): Run sends exactly the model and level that were priced.
    expect(request).toEqual({ mode: "generate", prompt: "a blue lamp", sources: [], canvas: { canvasId: "e2e" }, model: "mock-image-1", resolution: "1k" });
    // Each conversation is its own agent (audit 2026-12-08), so one chat cannot remove another chat's nodes.
    const me = `agent:chat.${(events[0] as { conversationId: string }).conversationId}`;

    // the user clicks Run on the card: the app's own body (the request as estimated, maxCredits = the estimate, the
    // approved tuple), no run header.
    const run = await generate.POST(new Request(`${origin}/api/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(runBody(request, ests[0]!.estimate)) }));
    expect(run.status).toBe(202);
    const { job } = (await run.json()) as { job: { itemId: string; requestedBy: string } };
    expect(job.requestedBy).not.toBe(me);
    await settleJobs();
    const { nodes, sections } = await withFixtureDoc(sync.hocuspocus, "e2e", (doc) => ({
      nodes: listItemNodes(doc),
      sections: [...root(doc, "sections").values()].map((s: { toJSON(): Record<string, unknown> }) => s.toJSON()),
    }));
    expect(sections).toEqual([expect.objectContaining({ name: "Ideas", createdBy: me })]);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({ itemId: job.itemId });
    expect(nodes[0]!.genStatus ?? null).toBeNull();
    expect(nodes[0]!.cache?.cover).toMatch(/^\/media\/store\//);
  });
});

/**
 * G-A8 end to end (Sol review 2026-12-08): a fake claude (fake-claude/estimate-choice.mjs) calls estimate_generation
 * through the real stash MCP server with a non-default choice; the owner's Run is built by the app's own runBody. The
 * Higgsfield provider runs against a fake CLI that records its argv: `generate create` must get exactly the approved
 * model, resolution, quality and aspect, and the ledger must hold the approved price. It shares this file's sync and
 * HTTP servers: the repo has three isolated test ports, and a second file holding two more starves the others.
 */
describe("G-A8: agent estimate with a non-default choice -> card -> owner Run -> CLI", () => {
  it("the CLI gets exactly the approved model, resolution, quality and aspect, and the ledger holds the approved price", { timeout: 30_000 }, async () => {
    // Higgsfield only with the fake CLI in place; afterEach-style restore in finally, never unset.
    process.env.STASH_GEN_DAILY_CAP = "20";
    process.env.STASH_HIGGSFIELD_BIN = fakeBin;
    if (!existsSync(fakeBin)) throw new Error("refusing: the fake higgsfield CLI is not in place");
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    // Paid Run is opt-in (narrow 2026-12-08): this contract runs the paid path.
    process.env.STASH_GEN_PAID_RUN = "1";
    try {
      process.env.STASH_CLAUDE_BIN = FAKE("estimate-choice");
      const res = await chat.POST(
        new Request(`${origin}/api/agent/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ scope: { type: "canvas", canvasId: "e2e-choice" }, message: "price a lamp", context: { surface: "canvas" } }),
        }),
      );
      const events = await ndjson(res).rest();
      expect(events.at(-1)).toMatchObject({ type: "done", answer: "Priced a lamp." });
      const ests = events.filter((e): e is Extract<ChatEvent, { type: "estimate" }> => e.type === "estimate");
      expect(ests).toHaveLength(1);
      const { estimate: est, request } = ests[0]!;
      expect(est).toMatchObject({ provider: "higgsfield", model: "gpt_image_2", resolution: "4k", quality: "low", credits: PRICE, allowed: true });
      expect(request).toMatchObject({ model: "gpt_image_2", resolution: "4k", quality: "low", canvas: { canvasId: "e2e-choice" } });
      // The tool has no aspect input: the estimate resolves one, and the approval carries it.
      expect(typeof est.aspect).toBe("string");
      const aspect = est.aspect as string;
      const [agentCost] = calls();
      expect(agentCost).toEqual(["generate", "cost", "gpt_image_2", "--prompt=a blue lamp", `--aspect_ratio=${aspect}`, "--resolution=4k", "--quality=low", "--json"]);

      // The owner clicks Run on the card: the app's own body builder, nothing else.
      rmSync(fakeLog, { force: true });
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])))));
      const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
      const before = spent();
      const body = runBody(request!, est)!;
      expect(body.approved).toEqual({ provider: "higgsfield", model: "gpt_image_2", resolution: "4k", quality: "low", aspect, sourceCount: 0, credits: PRICE, key: est.approvalKey });
      const run = await generate.POST(new Request(`${origin}/api/generate`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
      expect(run.status).toBe(202);
      const { job: started } = (await run.json()) as { job: { id: string } };
      await settleJobs();

      const shared = ["gpt_image_2", "--prompt=a blue lamp", `--aspect_ratio=${aspect}`, "--resolution=4k", "--quality=low"];
      expect(calls()).toEqual([
        ["generate", "cost", ...shared, "--json"],
        ["generate", "create", ...shared, "--wait", "--wait-timeout", "5m", "--json"],
      ]);
      const jr = await jobRoute.GET(new Request(`${origin}/api/generate/${started.id}`), { params: Promise.resolve({ jobId: started.id }) });
      const job = GenJobSchema.parse(((await jr.json()) as { job: unknown }).job);
      expect(job).toMatchObject({ status: "success", model: "gpt_image_2", resolution: "4k", quality: "low", credits: PRICE });
      expect(spent() - before).toBe(PRICE);
    } finally {
      await settleJobs();
      process.env.STASH_GEN_PROVIDER = "mock";
      delete process.env.STASH_GEN_PAID_RUN;
      process.env.STASH_HIGGSFIELD_BIN = NO_CLI;
      vi.unstubAllGlobals();
    }
  });
});
