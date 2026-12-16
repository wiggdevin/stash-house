// @vitest-environment node
/**
 * Generation options G1 (brief docs/plans/2026-12-08-generation-options-brief.md, amendment G-A1..G-A8): the options
 * table against the saved CLI fixtures, the one normalizer (refusals before any CLI call), the one argument builder
 * shared by `generate cost` and `generate create`, the run bound to the approved provider and choice, the reported
 * charge kept beside the approved one, mock pricing, Kie, the options route, and old records still parsing.
 *
 * The Higgsfield cases run the real provider against a fake CLI (STASH_HIGGSFIELD_BIN) that records its argv and
 * prints canned JSON; `withFakeHiggsfield` refuses to switch the provider unless the bin is that fake, so no test can
 * reach the real `higgsfield` binary. No test reads a library item (CI has no stash-library-data).
 */
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatEventSchema,
  GenEstimateSchema,
  GenJobResponseSchema,
  GenJobSchema,
  GenOptionsResponseSchema,
  StashItemSchema,
  type GenJob,
} from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("gen-options");
const { getStore } = await import("@stash/data");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const optionsRoute = await import("@/app/api/generate/options/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { settleJobs, agentStore } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { HIGGSFIELD_TABLE, MOCK_TABLE, publicOptions } = await import("@/agent-server/providers/options");
const { KIE_TABLE } = await import("@/agent-server/providers/kie");
const { solidPng } = await import("@/agent-server/providers/mock");
const { runBody } = await import("@/agent-ui/run-body");

const FIXTURES = join(import.meta.dirname, "fixtures", "higgsfield-models");
/** The vitest setting for STASH_HIGGSFIELD_BIN: a path that does not exist, so no test can reach the real CLI. */
const NO_CLI = "/nonexistent/higgsfield-disabled-in-tests";
const fakeBin = join(dir, "fake-higgsfield.mjs");
const fakeLog = join(dir, "fake-higgsfield.log");
const fakeReply = join(dir, "fake-higgsfield.json");

// The CLI runs with a PATH/HOME-only environment, so the fake reads its paths from its own text, not from settings.
writeFileSync(
  fakeBin,
  `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(fakeLog)}, JSON.stringify(args) + "\\n");
const reply = JSON.parse(readFileSync(${JSON.stringify(fakeReply)}, "utf8"));
const flag = (name) => (args.find((a) => a.startsWith("--" + name + "=")) ?? "").slice(name.length + 3) || null;
if (args[1] === "cost") {
  // prices: "<model>|<resolution>|<quality>" -> credits, read from the argv the app sent (no --image on a cost call).
  const credits = reply.prices ? (reply.prices[args[2] + "|" + flag("resolution") + "|" + flag("quality")] ?? null) : reply.cost;
  process.stdout.write(JSON.stringify({ credits }));
} else {
  if (reply.createBig) process.stdout.write("x".repeat(reply.createBig));
  else process.stdout.write(reply.createRaw ?? JSON.stringify([reply.create]));
  if (reply.createExit) process.exitCode = reply.createExit;
}
`,
);
chmodSync(fakeBin, 0o755);

const calls = (): string[][] => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const reply = (cost: number, create: Record<string, unknown> = { status: "completed", result_url: "https://d1.cloudfront.net/r.png", credits: cost }) =>
  writeFileSync(fakeReply, JSON.stringify({ cost, create }));

/** Switch to the Higgsfield provider for one test, only with the fake CLI in place. */
function withFakeHiggsfield() {
  process.env.STASH_HIGGSFIELD_BIN = fakeBin;
  if (process.env.STASH_HIGGSFIELD_BIN !== fakeBin || !existsSync(fakeBin)) throw new Error("refusing: the fake higgsfield CLI is not in place");
  process.env.STASH_GEN_PROVIDER = "higgsfield";
  rmSync(fakeLog, { force: true });
  reply(2);
}

beforeEach(() => {
  process.env.STASH_GEN_PROVIDER = "mock";
  // The paid-path tests run the paid path: paid Run is opt-in (narrow 2026-12-08); the gate's own tests unset it.
  process.env.STASH_GEN_PAID_RUN = "1";
  process.env.STASH_GEN_DAILY_CAP = "20";
  process.env.STASH_MOCK_GEN_CREDITS = "1";
  delete process.env.STASH_MOCK_GEN_FAIL;
  delete process.env.STASH_MOCK_GEN_DELAY_MS;
});

afterEach(async () => {
  await settleJobs();
  process.env.STASH_GEN_PROVIDER = "mock";
  // Back to the vitest sentinel (a missing binary), never unset: unset would fall back to the real `higgsfield`.
  process.env.STASH_HIGGSFIELD_BIN = NO_CLI;
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await settleJobs();
  rmSync(dir, { recursive: true, force: true });
});

const estimate = async (body: Record<string, unknown>) => {
  const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a red chair on grass", ...body }));
  return { status: res.status, body: (await res.json()) as { estimate?: unknown; error?: string; code?: string } };
};
const start = async (body: Record<string, unknown>) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a red chair on grass", maxCredits: 100, ...body })));
  return { status: res.status, body: (await res.json()) as { job?: GenJob; error?: string; code?: string } };
};
const getJob = async (id: string) =>
  GenJobResponseSchema.parse(await (await jobRoute.GET(new Request(`${BASE}/api/generate/${id}`), { params: Promise.resolve({ jobId: id }) })).json()).job;

type Param = { name: string; enum?: string[] | null; default: unknown };
const fixture = (id: string) => JSON.parse(readFileSync(join(FIXTURES, `${id}.json`), "utf8")) as { job_type: string; type: string; params: Param[] };
const paramOf = (id: string, name: string) => fixture(id).params.find((p) => p.name === name) ?? null;

describe("1. the table against the saved CLI fixtures", () => {
  it("has a fixture for every model and alias, and offers no value, aspect or pinned flag the fixture lacks", () => {
    const files = new Set(readdirSync(FIXTURES));
    for (const m of HIGGSFIELD_TABLE.models) {
      for (const id of [m.id, ...(m.aliases ?? [])]) {
        expect(files.has(`${id}.json`), id).toBe(true);
        expect(fixture(id).type, id).toBe("image");
        // An alias is the same CLI model (same job_type).
        expect(fixture(id).job_type, id).toBe(fixture(m.id).job_type);
      }
      const res = paramOf(m.id, "resolution");
      const qual = paramOf(m.id, "quality");
      if (m.resolution) {
        expect(res, `${m.id} resolution`).not.toBeNull();
        for (const v of m.resolution.values) expect(res!.enum, `${m.id} resolution ${v}`).toContain(v);
        expect(m.resolution.values, `${m.id} default`).toContain(m.resolution.default);
      }
      if (m.quality) {
        expect(qual, `${m.id} quality`).not.toBeNull();
        for (const v of m.quality.values) expect(qual!.enum, `${m.id} quality ${v}`).toContain(v);
        expect(m.quality.values).toContain(m.quality.default);
        // The quality is the level only on a model without a resolution flag (Soul).
        if (m.quality.level) expect(res, `${m.id} has a resolution flag`).toBeNull();
      }
      const aspects = paramOf(m.id, "aspect_ratio")!.enum!;
      for (const a of m.aspects) expect(aspects, `${m.id} aspect ${a}`).toContain(a);
      expect(m.aspects).not.toContain("auto");
      for (const [k, v] of Object.entries(m.fixed)) {
        const p = paramOf(m.id, k);
        expect(p, `${m.id} pinned --${k}`).not.toBeNull();
        if (p!.enum) expect(p!.enum, `${m.id} pinned --${k}=${v}`).toContain(v);
      }
      // A model with batch_size or output_format pins them (batch 2 doubles the price).
      if (paramOf(m.id, "batch_size")) expect(m.fixed.batch_size, m.id).toBe("1");
      if (paramOf(m.id, "output_format")) expect(m.fixed.output_format, m.id).toBe("png");
    }
  });

  it("every model, level and quality the table offers had a live price (saved `generate cost` matrix, no spend)", () => {
    const matrix = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "higgsfield-cost-matrix.json"), "utf8")) as {
      rows: { model: string; resolution: string | null; quality: string | null; credits: number | null }[];
    };
    const priced = new Map(matrix.rows.map((r) => [`${r.model}|${r.resolution}|${r.quality}`, r.credits]));
    for (const m of HIGGSFIELD_TABLE.models)
      for (const lv of m.resolution?.values ?? [null])
        for (const q of m.quality?.values ?? [null]) {
          const c = priced.get(`${m.id}|${lv}|${q}`);
          expect(typeof c === "number" && c > 0, `${m.id} ${lv} ${q}`).toBe(true);
        }
  });

  it("offers one Nano Banana Pro entry (nano_banana_2, the default) and stops Nano Banana 3 at 4K", () => {
    expect(HIGGSFIELD_TABLE.models.filter((m) => m.label === "Nano Banana Pro").map((m) => m.id)).toEqual(["nano_banana_2"]);
    expect(HIGGSFIELD_TABLE.defaults).toEqual({ generate: "nano_banana_2", remix: "nano_banana_2" });
    expect(HIGGSFIELD_TABLE.models.find((m) => m.id === "nano_banana_3")!.resolution!.values).toEqual(["1k", "2k", "4k"]);
    expect(HIGGSFIELD_TABLE.models.find((m) => m.id === "gpt_image_2_6")!.quality!.values).not.toContain("auto");
  });
});

describe("2. refusals before any provider call", () => {
  const refused: [string, Record<string, unknown>, RegExp][] = [
    ["an unknown model", { model: "seedance_2_0" }, /not an image model/],
    ["a level the model lacks", { model: "nano_banana_3", resolution: "8k" }, /no resolution 8k/],
    ["a quality on a model without one", { model: "nano_banana_2", quality: "high" }, /no quality/],
    ["a resolution on Soul (its level is its quality)", { model: "text2image_soul_v2", resolution: "2k" }, /no level/],
    ["auto quality", { model: "gpt_image_2_6", quality: "auto" }, /no quality auto/],
    ["a remix on a generate-only model", { mode: "remix", model: "nano_banana_3", sources: [{ itemId: "u_x" }] }, /cannot remix/],
    ["two sources on Soul", { model: "text2image_soul_v2", sources: [{ itemId: "u_a" }, { itemId: "u_b" }] }, /at most 1 source image/],
  ];
  it.each(refused)("refuses %s with 422 and zero CLI calls (estimate and run)", async (_name, body, message) => {
    withFakeHiggsfield();
    const e = await estimate(body);
    expect(e.status).toBe(422);
    expect(e.body.error).toMatch(message);
    const r = await start(body);
    expect(r.status).toBe(422);
    expect(calls()).toEqual([]);
  });
});

describe("3. one argument builder for cost and create", () => {
  const fetchPng = () => vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])))));

  it("passes --resolution and --quality exactly, pins batch 1 and PNG, and sends the same arguments to cost and create", async () => {
    withFakeHiggsfield();
    fetchPng();
    const body = { model: "gpt_image_2_6", resolution: "4k", quality: "max", width: 1024, height: 576 };
    const e = await estimate(body);
    expect(e.status).toBe(200);
    expect(GenEstimateSchema.parse(e.body.estimate)).toMatchObject({ provider: "higgsfield", model: "gpt_image_2_6", resolution: "4k", quality: "max", aspect: "16:9", credits: 2, livePrice: true });
    const { approved } = runBody({ mode: "generate", prompt: "a red chair on grass", sources: [], ...body }, GenEstimateSchema.parse(e.body.estimate))!;
    const r = await start({ ...body, maxCredits: 2, provider: "higgsfield", approved });
    expect(r.status).toBe(202);
    await settleJobs();
    const [cost, cost2, create] = calls();
    const shared = ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"];
    expect(cost).toEqual(["generate", "cost", ...shared, "--json"]);
    // The run estimates again first, with the same arguments.
    expect(cost2).toEqual(cost);
    expect(create).toEqual(["generate", "create", ...shared, "--wait", "--wait-timeout", "5m", "--json"]);
  });

  it("writes out the defaults when the request omits them, and passes only flags the model has", async () => {
    withFakeHiggsfield();
    await estimate({});
    await estimate({ model: "text2image_soul_v2", quality: "1.5k", width: 2048, height: 1024 });
    await estimate({ model: "nano_banana_pro" });
    const [dflt, soul, alias] = calls();
    expect(dflt).toEqual(["generate", "cost", "nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--json"]);
    // Soul: no resolution flag, its level is --quality; no 21:9 (the CLI refuses it), 2:1 maps to 16:9.
    expect(soul).toEqual(["generate", "cost", "text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--quality=1.5k", "--json"]);
    // The old alias resolves to the one entry.
    expect(alias).toEqual(dflt);
  });

  it("a failed live price refuses the estimate and the run: no fallback price, no create", async () => {
    withFakeHiggsfield();
    const confirmed = await withApproval({ mode: "generate", prompt: "a red chair on grass", resolution: "4k", maxCredits: 2 });
    writeFileSync(fakeReply, JSON.stringify({ cost: null, create: {} }));
    const e = await estimate({ resolution: "4k" });
    expect(e.status).toBe(502);
    const r = await start(confirmed);
    expect(r.status).toBe(502);
    expect(calls().map((c) => c[1])).toEqual(["cost", "cost", "cost"]);
  });
});

describe("G-A3/G-A6: the run is bound to the approval; the reported charge is kept", () => {
  it("refuses a run whose provider is not the configured one (409), before any price or spend", async () => {
    const before = agentStore(fixtureScope()).spentOn(localDay(new Date()));
    const r = await start({ provider: "higgsfield", maxCredits: 1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("estimate_changed");
    expect(agentStore(fixtureScope()).spentOn(localDay(new Date()))).toBe(before);
  });

  it("a higher fresh price at the chosen level needs a new approval (409 estimate_changed)", async () => {
    // Mock at 1 credit: 4k costs 3, the card approved 1.
    const r = await start({ resolution: "4k", maxCredits: 1 });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("estimate_changed");
  });

  it("a provider that reports a higher charge: counted in full, kept beside the approved estimate", async () => {
    withFakeHiggsfield();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])))));
    reply(2, { status: "completed", result_url: "https://d1.cloudfront.net/r.png", credits: 9 });
    const before = agentStore(fixtureScope()).spentOn(localDay(new Date()));
    const r = await start({ maxCredits: 2, provider: "higgsfield" });
    expect(r.status).toBe(202);
    await settleJobs();
    const job = await getJob(r.body.job!.id);
    expect(job).toMatchObject({ status: "success", credits: 2, approvedCredits: 2, chargedCredits: 9, resolution: "2k" });
    expect(agentStore(fixtureScope()).spentOn(localDay(new Date())) - before).toBe(9);
  });

  it("a provider that charges and returns a bad result: the charge stays on the job and in the ledger", async () => {
    withFakeHiggsfield();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    reply(2, { status: "completed", result_url: "https://evil.example.com/r.png", credits: 3 });
    const before = agentStore(fixtureScope()).spentOn(localDay(new Date()));
    const r = await start({ maxCredits: 2 });
    await settleJobs();
    const job = await getJob(r.body.job!.id);
    expect(job).toMatchObject({ status: "failure", errorCode: "bad_result", credits: 2, chargedCredits: 3 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(agentStore(fixtureScope()).spentOn(localDay(new Date())) - before).toBe(3);
  });
});

describe("7. the job and the saved item record the model and level that ran", () => {
  it("stores the requested choice on the job, the typed provenance and the rights note", async () => {
    const r = await start({ model: "mock-image-hq", resolution: "2k", quality: "high", maxCredits: 4 });
    expect(r.status).toBe(202);
    expect(r.body.job).toMatchObject({ model: "mock-image-hq", resolution: "2k", quality: "high", aspect: "1:1", credits: 4, approvedCredits: 4 });
    await settleJobs();
    const job = await getJob(r.body.job!.id);
    expect(job.status).toBe("success");
    const item = StashItemSchema.parse(getStore(fixtureScope()).getItem(job.itemId));
    expect(item.provenance.generation).toMatchObject({ model: "mock-image-hq", resolution: "2k", quality: "high" });
    expect(item.rights.note).toContain("mock mock-image-hq (requested level 2k, quality high)");
  });

  it("old jobs, estimates, items and estimate events without the fields still parse, and no level is invented", () => {
    const oldJob = {
      id: `g_${"a".repeat(32)}`, status: "success", mode: "generate", provider: "higgsfield", model: "nano_banana_2", prompt: "p",
      sources: [], credits: 2, itemId: `u_${"b".repeat(32)}`, canvasId: null, nodeId: null, requestedBy: "user", errorCode: null,
      createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const job = GenJobSchema.parse(oldJob);
    expect(job.resolution).toBeUndefined();
    const oldEstimate = { provider: "higgsfield", model: "nano_banana_2", credits: 2, spentToday: 0, dailyCap: 20, allowed: true, reason: null, sendsMedia: [] };
    expect(GenEstimateSchema.parse(oldEstimate).resolution).toBeUndefined();
    expect(ChatEventSchema.safeParse({ type: "estimate", callId: "c", estimate: oldEstimate }).success).toBe(true);
    expect(ChatEventSchema.safeParse({ type: "estimate", callId: "c", estimate: oldEstimate, request: { mode: "generate", prompt: "p", sources: [] } }).success).toBe(true);
  });
});

describe("G-A5: mock and Kie", () => {
  it("the mock is a free placeholder by default, at every level, also at the cap", async () => {
    process.env.STASH_MOCK_GEN_CREDITS = "0";
    process.env.STASH_GEN_DAILY_CAP = "0";
    for (const resolution of ["1k", "2k", "4k"]) {
      const e = await estimate({ resolution });
      expect(GenEstimateSchema.parse(e.body.estimate)).toMatchObject({ credits: 0, allowed: true, model: "mock-image-1", resolution });
    }
    const r = await start({ resolution: "4k", maxCredits: 0 });
    expect(r.status).toBe(202);
  });

  it("with the opt-in mock-credit test setting the price rises with the level and the quality", async () => {
    const credits = async (body: Record<string, unknown>) => GenEstimateSchema.parse((await estimate(body)).body.estimate).credits;
    expect(await credits({})).toBe(1);
    expect(await credits({ resolution: "2k" })).toBe(2);
    expect(await credits({ resolution: "4k" })).toBe(3);
    expect(await credits({ model: "mock-image-hq", resolution: "2k", quality: "high" })).toBe(4);
  });

  it("Kie offers one model per mode and no level; a wrong model or any level is refused, never ignored", async () => {
    process.env.STASH_GEN_PROVIDER = "kie";
    const ok = await estimate({});
    expect(GenEstimateSchema.parse(ok.body.estimate)).toMatchObject({ provider: "kie", model: "google/nano-banana", credits: 4, livePrice: false, resolution: null, quality: null });
    expect((await estimate({ resolution: "1k" })).status).toBe(422);
    expect((await estimate({ quality: "high" })).status).toBe(422);
    expect((await estimate({ model: "google/nano-banana-edit" })).status).toBe(422);
    expect((await estimate({ mode: "remix", model: "google/nano-banana", sources: [{ itemId: "u_x" }] })).status).toBe(422);
    expect((await estimate({ mode: "remix", resolution: "2k", sources: [{ itemId: "u_x" }] })).status).toBe(422);
    expect((await estimate({ sources: [{ itemId: "u_x" }] })).body.code).toBe("references_unsupported");
    expect(KIE_TABLE.models.map((m) => m.modes)).toEqual([["generate"], ["remix"]]);
  });
});

describe("GET /api/generate/options", () => {
  it("returns the configured provider's table without prices, aspects or pinned flags", async () => {
    const res = await optionsRoute.GET(new Request(`${BASE}/api/generate/options`));
    expect(res.status).toBe(200);
    const { options } = GenOptionsResponseSchema.parse(await res.json());
    expect(options.provider).toBe("mock");
    expect(options.models.map((m) => m.id)).toEqual(MOCK_TABLE.models.map((m) => m.id));
    const raw = JSON.stringify(options);
    expect(raw).not.toMatch(/credits|aspects|fixed|batch_size/);
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const hf = GenOptionsResponseSchema.parse(await (await optionsRoute.GET(new Request(`${BASE}/api/generate/options`))).json()).options;
    expect(hf.models.map((m) => m.id)).toEqual(["nano_banana_2", "nano_banana_2_lite", "nano_banana_3", "gpt_image_2", "gpt_image_2_6", "text2image_soul_v2"]);
  });

  it("refuses a foreign caller and answers OPTIONS like the estimate route", async () => {
    const foreign = await optionsRoute.GET(new Request(`${BASE}/api/generate/options`, { headers: { origin: "https://evil.example" } }));
    expect(foreign.status).toBe(403);
    const opt = await optionsRoute.OPTIONS(new Request(`${BASE}/api/generate/options`, { method: "OPTIONS" }));
    const est = await estimateRoute.OPTIONS(new Request(`${BASE}/api/generate/estimate`, { method: "OPTIONS" }));
    expect(opt.status).toBe(est.status);
  });
});

describe("agent rules", () => {
  it("list the configured provider's models and levels, with no price, and tell the agent to compare live estimates", async () => {
    const { generationOptionsRule } = await import("@/agent-server/runner");
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const rule = generationOptionsRule();
    for (const m of HIGGSFIELD_TABLE.models) expect(rule).toContain(m.id);
    expect(rule).toContain("gpt_image_2_6 (GPT Image 2.6; resolution 1k/2k/4k; quality low/medium/high/xhigh/max; generate only)");
    expect(rule).toContain("Default: nano_banana_2.");
    expect(rule).not.toMatch(/credit/i);
    expect(rule).toMatch(/cheapest only after comparing live estimates/);
  });
});

describe("fix batch after the Sol review (2026-12-08)", () => {
  type PriceRow = { model: string; resolution: string | null; quality: string | null; refs?: number; credits: number };
  const matrix = (name: string) => (JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as { rows: PriceRow[] }).rows;
  const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
  // These cases spend on purpose; the cap of 20 would refuse the later ones. The cap itself is tested elsewhere.
  beforeEach(() => void (process.env.STASH_GEN_DAILY_CAP = "1000"));

  // One fake CLI process per quote (over 40): slower than the 5 s default when the full suite runs in parallel.
  it("BLOCK 3: every enabled reference mode and count (0..maxSources) quotes the saved price for that many references", { timeout: 30_000 }, async () => {
    withFakeHiggsfield();
    // The fake prices the argv the app sends (a cost call carries no --image) from the no-reference matrix; the
    // expected value is the reference matrix row for the count, so the check is not circular.
    const prices = Object.fromEntries(matrix("higgsfield-cost-matrix.json").map((r) => [`${r.model}|${r.resolution}|${r.quality}`, r.credits]));
    writeFileSync(fakeReply, JSON.stringify({ prices, create: {} }));
    const withRefs = new Map(matrix("higgsfield-ref-price-matrix.json").map((r) => [`${r.model}|${r.resolution}|${r.quality}|${r.refs}`, r.credits]));
    const { higgsfieldProvider } = await import("@/agent-server/providers/higgsfield");
    const { normalizeChoice } = await import("@/agent-server/providers/options");
    let checked = 0;
    for (const m of HIGGSFIELD_TABLE.models) {
      // A model that takes no reference has one count (0): the no-reference matrix test above covers it.
      if (m.maxSources === 0) continue;
      for (const mode of m.modes)
        for (const lv of m.resolution?.values ?? [null])
          for (const q of m.quality?.values ?? [null])
            for (let n = mode === "remix" ? 1 : 0; n <= m.maxSources; n++) {
              const label = `${m.id} ${mode} ${lv} ${q} refs=${n}`;
              const want = withRefs.get(`${m.id}|${lv}|${q}|${n}`);
              expect(want, `no saved price for ${label}`).toBeTypeOf("number");
              const choice = normalizeChoice(HIGGSFIELD_TABLE, mode, { model: m.id, resolution: lv ?? undefined, quality: q ?? undefined, sourceCount: n });
              const { credits } = await higgsfieldProvider.estimate({ mode, prompt: "a red chair on grass", choice });
              expect(credits, label).toBe(want);
              checked++;
            }
    }
    expect(checked).toBeGreaterThan(40);
  });

  const runWith = async (create: Record<string, unknown>) => {
    withFakeHiggsfield();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])))));
    writeFileSync(fakeReply, JSON.stringify({ cost: 2, ...create }));
    const before = spent();
    const r = await start({ maxCredits: 2 });
    expect(r.status).toBe(202);
    await settleJobs();
    return { job: await getJob(r.body.job!.id), delta: spent() - before };
  };

  it("BLOCK 4: a nonzero exit that still prints a valid job keeps its reported charge (ledger 9, not 2)", async () => {
    const { job, delta } = await runWith({ createExit: 1, createRaw: JSON.stringify([{ status: "failed", credits: 9 }]) });
    expect(job).toMatchObject({ status: "failure", credits: 2, chargedCredits: 9 });
    expect(delta).toBe(9);
  });

  it("BLOCK 4: a nonzero exit with a valid job that reports no charge keeps the reservation", async () => {
    const { job, delta } = await runWith({ createExit: 1, createRaw: JSON.stringify([{ status: "failed" }]) });
    expect(job.status).toBe("failure");
    expect(job.chargedCredits ?? null).toBeNull();
    expect(delta).toBe(2);
  });

  it("BLOCK 4: a nonzero exit with garbage output keeps the reservation (the charge is unknown)", async () => {
    const { job, delta } = await runWith({ createExit: 1, createRaw: "Error: something {not json" });
    expect(job.status).toBe("failure");
    expect(job.chargedCredits ?? null).toBeNull();
    expect(delta).toBe(2);
  });

  it("BLOCK 4: a nonzero exit with output over the cap keeps the reservation and reads no charge", async () => {
    const { job, delta } = await runWith({ createExit: 1, createBig: 2 << 20 });
    expect(job.status).toBe("failure");
    expect(job.chargedCredits ?? null).toBeNull();
    expect(delta).toBe(2);
  });

  it("NIT 2: the fake CLI teardown put the missing-binary sentinel back (never unset)", () => {
    expect(process.env.STASH_HIGGSFIELD_BIN).toBe(NO_CLI);
  });

  // WARN 1: the approval binds the whole tuple; the server compares every field at Run.
  const BODY = { model: "mock-image-hq", resolution: "2k", quality: "high", width: 1024, height: 576 };
  const approvedFor = async () => {
    const est = GenEstimateSchema.parse((await estimate(BODY)).body.estimate);
    return {
      maxCredits: est.credits,
      approved: { provider: est.provider, model: est.model, resolution: est.resolution ?? null, quality: est.quality ?? null, aspect: est.aspect!, sourceCount: est.sourceCount ?? 0, credits: est.credits },
    };
  };

  it("WARN 1: a run whose approved tuple matches the fresh estimate starts", async () => {
    const a = await approvedFor();
    expect(a.approved).toEqual({ provider: "mock", model: "mock-image-hq", resolution: "2k", quality: "high", aspect: "16:9", sourceCount: 0, credits: 4 });
    const r = await start({ ...BODY, ...a });
    expect(r.status).toBe(202);
  });

  const mismatches: [string, Record<string, unknown>][] = [
    ["provider", { provider: "higgsfield" }],
    ["model", { model: "mock-image-1" }],
    ["resolution", { resolution: "1k" }],
    ["quality", { quality: "low" }],
    ["aspect", { aspect: "1:1" }],
    ["source count", { sourceCount: 1 }],
    ["a higher price", { credits: 5 }],
    ["a lower price", { credits: 3 }],
  ];
  it.each(mismatches)("WARN 1: a mismatch in %s answers 409 estimate_changed and spends nothing", async (_name, change) => {
    const a = await approvedFor();
    const before = spent();
    const r = await start({ ...BODY, maxCredits: Math.max(a.maxCredits, 5), approved: { ...a.approved, ...change } });
    expect(r.status).toBe(409);
    expect(r.body.code).toBe("estimate_changed");
    expect(spent()).toBe(before);
  });

  it("WARN 1: a run without the approved tuple is refused (400) and spends nothing", async () => {
    const before = spent();
    const res = await generate.POST(post("/api/generate", { mode: "generate", prompt: "a red chair on grass", ...BODY, maxCredits: 100, provider: "mock" }));
    expect(res.status).toBe(400);
    expect(spent()).toBe(before);
  });

  it("WARN 3: Kie keeps no charge it did not report; the ledger keeps the reservation", async () => {
    const keep = { key: process.env.KIE_API_KEY, poll: process.env.STASH_KIE_POLL_MS };
    process.env.STASH_GEN_PROVIDER = "kie";
    process.env.KIE_API_KEY = "test-not-a-key";
    process.env.STASH_KIE_POLL_MS = "100";
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (u: unknown) => {
          const url = String(u);
          if (url.endsWith("/jobs/createTask")) return Response.json({ code: 200, data: { taskId: "t1" } });
          if (url.includes("/jobs/recordInfo")) return Response.json({ code: 200, data: { state: "success", resultJson: JSON.stringify({ resultUrls: ["https://tempfile.aiquickdraw.com/r.png"] }) } });
          return new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])));
        }),
      );
      const before = spent();
      const r = await start({ maxCredits: 4 });
      expect(r.status).toBe(202);
      await settleJobs();
      const job = await getJob(r.body.job!.id);
      expect(job).toMatchObject({ status: "success", provider: "kie", credits: 4 });
      expect(job.chargedCredits ?? null).toBeNull();
      expect(spent() - before).toBe(4);
    } finally {
      if (keep.key === undefined) delete process.env.KIE_API_KEY;
      else process.env.KIE_API_KEY = keep.key;
      if (keep.poll === undefined) delete process.env.STASH_KIE_POLL_MS;
      else process.env.STASH_KIE_POLL_MS = keep.poll;
    }
  });
});

describe("narrow: paid Run gated (verify round 2026-12-08)", () => {
  const OFF = "Paid runs are off in this build. Estimates still work.";
  const REQ = { mode: "generate" as const, prompt: "a red chair on grass", sources: [] };
  const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
  const jobRows = () => {
    const db = new DatabaseSync(process.env.STASH_DB!, { readOnly: true });
    try {
      return (db.prepare("SELECT count(*) AS n FROM generation_jobs").get() as { n: number }).n;
    } finally {
      db.close();
    }
  };
  const priced = async () => runBody(REQ, GenEstimateSchema.parse((await estimate({})).body.estimate))!;
  const paidRunOf = async () => GenOptionsResponseSchema.parse(await (await optionsRoute.GET(new Request(`${BASE}/api/generate/options`))).json()).options.paidRun;

  beforeEach(() => {
    delete process.env.STASH_GEN_PAID_RUN;
    // The file shares one ledger for the day: earlier runs would reach the test cap of 20 (as the block above).
    process.env.STASH_GEN_DAILY_CAP = "1000";
  });

  it("a: higgsfield without the opt-in: 403 paid_run_off, no ledger change, no job row, no CLI call from the POST", async () => {
    withFakeHiggsfield();
    const body = await priced();
    rmSync(fakeLog, { force: true });
    const before = { spent: spent(), rows: jobRows() };
    const res = await generate.POST(post("/api/generate", body));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "paid_run_off", error: OFF });
    expect({ spent: spent(), rows: jobRows() }).toEqual(before);
    expect(calls()).toEqual([]);
  });

  it("b: kie without the opt-in: 403 paid_run_off and no fetch to Kie", async () => {
    const keep = process.env.KIE_API_KEY;
    process.env.STASH_GEN_PROVIDER = "kie";
    process.env.KIE_API_KEY = "test-not-a-key";
    try {
      const body = await priced();
      const fetchSpy = vi.fn(async () => Response.json({ code: 200, data: { taskId: "t1" } }));
      vi.stubGlobal("fetch", fetchSpy);
      const before = { spent: spent(), rows: jobRows() };
      const res = await generate.POST(post("/api/generate", body));
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "paid_run_off", error: OFF });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect({ spent: spent(), rows: jobRows() }).toEqual(before);
    } finally {
      if (keep === undefined) delete process.env.KIE_API_KEY;
      else process.env.KIE_API_KEY = keep;
    }
  });

  it("c: the estimate still prices higgsfield under the gate", async () => {
    withFakeHiggsfield();
    const e = await estimate({});
    expect(e.status).toBe(200);
    expect(GenEstimateSchema.parse(e.body.estimate)).toMatchObject({ provider: "higgsfield", credits: 2 });
    expect(calls().map((c) => c[1])).toEqual(["cost"]);
  });

  it("d: mock without the opt-in still runs end to end", async () => {
    const r = await generate.POST(post("/api/generate", await priced()));
    expect(r.status).toBe(202);
    await settleJobs();
    expect(await getJob(((await r.json()) as { job: GenJob }).job.id)).toMatchObject({ status: "success", provider: "mock" });
  });

  it("e: options say paidRun: higgsfield false without the opt-in, true with exactly 1; mock true; absent parses false", async () => {
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    expect(await paidRunOf()).toBe(false);
    process.env.STASH_GEN_PAID_RUN = "true";
    expect(await paidRunOf()).toBe(false);
    process.env.STASH_GEN_PAID_RUN = "1";
    expect(await paidRunOf()).toBe(true);
    delete process.env.STASH_GEN_PAID_RUN;
    process.env.STASH_GEN_PROVIDER = "mock";
    expect(await paidRunOf()).toBe(true);
    const { paidRun: _p, ...old } = publicOptions(HIGGSFIELD_TABLE, true);
    expect(GenOptionsResponseSchema.parse({ options: old }).options.paidRun).toBe(false);
  });
});

it.each([3, Number.NaN])("records provider charge %s and both image sizes on job and item", async (credits) => {
  // Earlier provider fixtures share today's ledger. Give this run exactly its quoted headroom.
  process.env.STASH_GEN_DAILY_CAP = String(agentStore(fixtureScope()).spentOn(localDay(new Date())) + 2);
  const { mockProvider } = await import("@/agent-server/providers/mock");
  const stub = vi.spyOn(mockProvider,"follow").mockResolvedValueOnce({
    bytes:solidPng(2752,1536,[1,2,3]), mime:"image/png", width:2752,height:1536,credits,model:"mock-image-1"
  });
  try {
    const r = await start({width:2048,height:1152,resolution:"2k",maxCredits:2});
    expect(r.status,JSON.stringify(r.body)).toBe(202);
    await settleJobs();
    const job = await getJob(r.body.job!.id);
    const generation = getStore(fixtureScope()).getItem(job.itemId)?.provenance.generation;
    expect(generation?.chargedCredits).toBe(Number.isNaN(credits) ? null : credits);
    expect(generation?.quotedCredits).toBe(2);
    expect(job.chargedCredits).toBe(generation?.chargedCredits);
    const sizes = {width:2048,height:1152,resultWidth:2752,resultHeight:1536};
    expect(job).toMatchObject(sizes);
    expect(generation).toMatchObject(sizes);
  } finally { stub.mockRestore(); }
});

it("creates a canvas with a server id from a name or title", async () => {
  const {POST} = await import("@/app/api/canvases/route");
  for(const field of ["title","name"]){
    const response = await POST(post("/api/canvases",{[field]:"Test canvas"}));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({id:expect.any(String)});
  }
});

it("offers Astra through Codex as the only GPT model", async () => {
  const {agentModels} = await import("@/agent-server/models");
  expect(agentModels().filter(m=>m.provider==="gpt")).toEqual([expect.objectContaining({id:"gpt-6.3-astra",runner:"codex-cli"})]);
});
