// @vitest-environment node
import { createServer } from "node:http";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatEventSchema, GenEstimateSchema, GenJobResponseSchema, GenJobSchema, GenOptionsResponseSchema, StashItemSchema, type ChatEvent, type GenJob } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, sleep, tempStore, withApproval } from "./helpers";

const dir = tempStore("gen-options");
const { getStore } = await import("@stash/data");
const generate = await import("@/app/api/generate/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const optionsRoute = await import("@/app/api/generate/options/route");
const jobRoute = await import("@/app/api/generate/[jobId]/route");
const { estimateForRequest } = await import("@/agent-server/jobs");
const { generationOptionsRule, runChat } = await import("@/agent-server/runner");
const { conversationRefMap } = await import("@/agent-server/refs");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { localDay } = await import("@/agent-server/costs");
const { HIGGSFIELD_TABLE, MOCK_TABLE, normalizeChoice, publicOptions } = await import("@/agent-server/providers/options");
const { higgsfieldProvider } = await import("@/agent-server/providers/higgsfield");
const { KIE_TABLE } = await import("@/agent-server/providers/kie");
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");
const { runBody } = await import("@/agent-ui/run-body");

const FIXTURES = join(import.meta.dirname, "fixtures", "higgsfield-models"), NO_CLI = "/nonexistent/higgsfield-disabled-in-tests";
const fakeBin = join(dir, "fake-higgsfield.mjs"), fakeLog = join(dir, "fake-higgsfield.log"), fakeReply = join(dir, "fake-higgsfield.json");

writeFileSync(fakeBin, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2); appendFileSync(${JSON.stringify(fakeLog)}, JSON.stringify(args) + "\\n");
const reply = JSON.parse(readFileSync(${JSON.stringify(fakeReply)}, "utf8"));
const flag = (n) => (args.find((a) => a.startsWith("--" + n + "=")) ?? "").slice(n.length + 3) || null;
if (args[1] === "cost") process.stdout.write(JSON.stringify({ credits: reply.prices ? (reply.prices[args[2] + "|" + flag("resolution") + "|" + flag("quality")] ?? null) : reply.cost }));
else { process.stdout.write(reply.createBig ? "x".repeat(reply.createBig) : (reply.createRaw ?? JSON.stringify([reply.create]))); if (reply.createExit) process.exitCode = reply.createExit; }
`);
chmodSync(fakeBin, 0o755);

const calls = (): string[][] => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const reply = (cost: number, create: Record<string, unknown> = { status: "completed", result_url: "https://d1.cloudfront.net/r.png", credits: cost }) => writeFileSync(fakeReply, JSON.stringify({ cost, create }));
const spent = () => agentStore(fixtureScope()).spentOn(localDay(new Date()));
const fetchPng = () => vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])))));
const withFakeHiggsfield = () => { process.env.STASH_HIGGSFIELD_BIN = fakeBin; process.env.STASH_GEN_PROVIDER = "higgsfield"; rmSync(fakeLog, { force: true }); reply(2); };

beforeEach(() => {
  Object.assign(process.env, { STASH_GEN_PROVIDER: "mock", STASH_GEN_PAID_RUN: "1", STASH_GEN_DAILY_CAP: "1000", STASH_MOCK_GEN_CREDITS: "1" });
  delete process.env.STASH_MOCK_GEN_FAIL; delete process.env.STASH_MOCK_GEN_DELAY_MS;
});
afterEach(async () => {
  await settleJobs();
  process.env.STASH_GEN_PROVIDER = "mock"; process.env.STASH_HIGGSFIELD_BIN = NO_CLI;
  delete process.env.KIE_API_KEY; delete process.env.STASH_KIE_POLL_MS; vi.unstubAllGlobals();
});
afterAll(async () => { await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

const estimate = async (body: Record<string, unknown>) => {
  const res = await estimateRoute.POST(post("/api/generate/estimate", { mode: "generate", prompt: "a red chair on grass", ...body }));
  return { status: res.status, body: (await res.json()) as { estimate?: Record<string, unknown> & { approvalKey?: string; credits: number }; error?: string; code?: string } };
};
const start = async (body: Record<string, unknown>) => {
  const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a red chair on grass", maxCredits: 100, ...body })));
  return { status: res.status, body: (await res.json()) as { job?: GenJob; error?: string; code?: string } };
};
const getJob = async (id: string) => GenJobResponseSchema.parse(await (await jobRoute.GET(new Request(`${BASE}/api/generate/${id}`), { params: Promise.resolve({ jobId: id }) })).json()).job;
const keyStatus = async (key: string) => ((await (await jobRoute.GET(new Request(`${BASE}/api/generate/${key}`), { params: Promise.resolve({ jobId: key }) })).json()) as { key: { status: string } }).key.status;

describe("Higgsfield fixtures, cost/create argv & ref price matrix", () => {
  type Param = { name: string; enum?: string[] | null; default: unknown };
  const fixture = (id: string) => JSON.parse(readFileSync(join(FIXTURES, `${id}.json`), "utf8")) as { job_type: string; type: string; params: Param[] };
  const paramOf = (id: string, name: string) => fixture(id).params.find((p) => p.name === name) ?? null;
  const matrix = (name: string) => (JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as { rows: { model: string; resolution: string | null; quality: string | null; refs?: number; credits: number }[] }).rows;

  it("validates table models, aliases, flags and cost matrix against saved CLI fixtures", () => {
    const files = new Set(readdirSync(FIXTURES));
    const priced = new Map(matrix("higgsfield-cost-matrix.json").map((r) => [`${r.model}|${r.resolution}|${r.quality}`, r.credits]));
    for (const m of HIGGSFIELD_TABLE.models) {
      for (const id of [m.id, ...(m.aliases ?? [])]) { expect(files.has(`${id}.json`), id).toBe(true); expect([fixture(id).type, fixture(id).job_type]).toEqual(["image", fixture(m.id).job_type]); }
      const res = paramOf(m.id, "resolution"), qual = paramOf(m.id, "quality"), aspects = paramOf(m.id, "aspect_ratio")!.enum!;
      if (m.resolution) { for (const v of m.resolution.values) expect(res!.enum).toContain(v); expect(m.resolution.values).toContain(m.resolution.default); }
      if (m.quality) { for (const v of m.quality.values) expect(qual!.enum).toContain(v); expect(m.quality.values).toContain(m.quality.default); if (m.quality.level) expect(res).toBeNull(); }
      for (const a of m.aspects) expect(aspects).toContain(a);
      expect(m.aspects).not.toContain("auto");
      for (const [k, v] of Object.entries(m.fixed)) { const p = paramOf(m.id, k)!; expect(p).not.toBeNull(); if (p.enum) expect(p.enum).toContain(v); }
      if (paramOf(m.id, "batch_size")) expect(m.fixed.batch_size).toBe("1");
      if (paramOf(m.id, "output_format")) expect(m.fixed.output_format).toBe("png");
      for (const lv of m.resolution?.values ?? [null]) for (const q of m.quality?.values ?? [null]) expect(priced.get(`${m.id}|${lv}|${q}`)).toBeGreaterThan(0);
    }
    expect(HIGGSFIELD_TABLE.models.filter((m) => m.label === "Nano Banana Pro").map((m) => m.id)).toEqual(["nano_banana_2"]);
    expect(HIGGSFIELD_TABLE.defaults).toEqual({ generate: "nano_banana_2", remix: "nano_banana_2" });
    expect(HIGGSFIELD_TABLE.models.find((m) => m.id === "nano_banana_3")!.resolution!.values).toEqual(["1k", "2k", "4k"]);
    expect(HIGGSFIELD_TABLE.models.find((m) => m.id === "gpt_image_2_6")!.quality!.values).not.toContain("auto");
  });

  it("sends identical flags to cost/create, expands defaults/aliases, and fails closed on missing live price", async () => {
    withFakeHiggsfield(); fetchPng();
    const body = { model: "gpt_image_2_6", resolution: "4k", quality: "max", width: 1024, height: 576 };
    const e = await estimate(body); expect(e.status).toBe(200);
    const est = GenEstimateSchema.parse(e.body.estimate);
    expect(est).toMatchObject({ provider: "higgsfield", model: "gpt_image_2_6", resolution: "4k", quality: "max", aspect: "16:9", credits: 2, livePrice: true });
    expect((await start({ ...body, maxCredits: 2, provider: "higgsfield", approved: runBody({ mode: "generate", prompt: "a red chair on grass", sources: [], ...body }, est)!.approved })).status).toBe(202);
    await settleJobs();
    const shared = ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"];
    expect(calls()).toEqual([["generate", "cost", ...shared, "--json"], ["generate", "cost", ...shared, "--json"], ["generate", "create", ...shared, "--wait", "--wait-timeout", "5m", "--json"]]);

    rmSync(fakeLog, { force: true });
    await estimate({}); await estimate({ model: "text2image_soul_v2", quality: "1.5k", width: 2048, height: 1024 }); await estimate({ model: "nano_banana_pro" });
    const [dflt, soul, alias] = calls();
    expect(dflt).toEqual(["generate", "cost", "nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--json"]);
    expect(soul).toEqual(["generate", "cost", "text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--quality=1.5k", "--json"]);
    expect(alias).toEqual(dflt);

    rmSync(fakeLog, { force: true });
    const confirmed = await withApproval({ mode: "generate", prompt: "a red chair on grass", resolution: "4k", maxCredits: 2 });
    writeFileSync(fakeReply, JSON.stringify({ cost: null, create: {} }));
    expect([(await estimate({ resolution: "4k" })).status, (await start(confirmed)).status, calls().map((c) => c[1])]).toEqual([502, 502, ["cost", "cost", "cost"]]);
  });

  it("quotes the saved ref-price matrix for every enabled mode and source count", { timeout: 30_000 }, async () => {
    withFakeHiggsfield();
    writeFileSync(fakeReply, JSON.stringify({ prices: Object.fromEntries(matrix("higgsfield-cost-matrix.json").map((r) => [`${r.model}|${r.resolution}|${r.quality}`, r.credits])), create: {} }));
    const withRefs = new Map(matrix("higgsfield-ref-price-matrix.json").map((r) => [`${r.model}|${r.resolution}|${r.quality}|${r.refs}`, r.credits]));
    let checked = 0;
    for (const m of HIGGSFIELD_TABLE.models) if (m.maxSources > 0)
      for (const mode of m.modes) for (const lv of m.resolution?.values ?? [null]) for (const q of m.quality?.values ?? [null])
        for (let n = mode === "remix" ? 1 : 0; n <= m.maxSources; n++, checked++)
          expect((await higgsfieldProvider.estimate({ mode, prompt: "a red chair on grass", choice: normalizeChoice(HIGGSFIELD_TABLE, mode, { model: m.id, resolution: lv ?? undefined, quality: q ?? undefined, sourceCount: n }) })).credits).toBe(withRefs.get(`${m.id}|${lv}|${q}|${n}`));
    expect(checked).toBeGreaterThan(40);
  });
});

describe("approval binding, reported charges, mock/Kie, options & paid-run gate", () => {
  const BODY = { model: "mock-image-hq", resolution: "2k", quality: "high", width: 1024, height: 576 };

  it("binds approval tuple fields, rejects missing/mismatched approvals, and stores provenance", async () => {
    const before = spent();
    expect([(await start({ provider: "higgsfield", maxCredits: 1 })).body.code, (await start({ resolution: "4k", maxCredits: 1 })).body.code, (await generate.POST(post("/api/generate", { mode: "generate", prompt: "a red chair on grass", ...BODY, maxCredits: 100, provider: "mock" }))).status, spent()]).toEqual(["estimate_changed", "estimate_changed", 400, before]);

    const est = GenEstimateSchema.parse((await estimate(BODY)).body.estimate);
    const approved = { provider: est.provider, model: est.model, resolution: est.resolution ?? null, quality: est.quality ?? null, aspect: est.aspect!, sourceCount: est.sourceCount ?? 0, credits: est.credits };
    for (const change of [{ provider: "higgsfield" }, { model: "mock-image-1" }, { resolution: "1k" }, { quality: "low" }, { aspect: "1:1" }, { sourceCount: 1 }, { credits: 5 }, { credits: 3 }]) {
      const r = await start({ ...BODY, maxCredits: 5, approved: { ...approved, ...change } });
      expect([r.status, r.body.code]).toEqual([409, "estimate_changed"]);
    }
    expect(spent()).toBe(before);

    const ok = await start({ ...BODY, maxCredits: est.credits, approved });
    expect(ok.status).toBe(202); await settleJobs();
    const job = await getJob(ok.body.job!.id), item = StashItemSchema.parse(getStore(fixtureScope()).getItem(job.itemId));
    expect(item.provenance.generation).toMatchObject({ model: "mock-image-hq", resolution: "2k", quality: "high" });
    expect(item.rights.note).toContain("mock mock-image-hq (requested level 2k, quality high)");

    const oldJob = { id: `g_${"a".repeat(32)}`, status: "success", mode: "generate", provider: "higgsfield", model: "nano_banana_2", prompt: "p", sources: [], credits: 2, itemId: `u_${"b".repeat(32)}`, canvasId: null, nodeId: null, requestedBy: "user", errorCode: null, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
    const oldEst = { provider: "higgsfield", model: "nano_banana_2", credits: 2, spentToday: 0, dailyCap: 20, allowed: true, reason: null, sendsMedia: [] };
    expect([GenJobSchema.parse(oldJob).resolution, GenEstimateSchema.parse(oldEst).resolution, ChatEventSchema.safeParse({ type: "estimate", callId: "c", estimate: oldEst, request: { mode: "generate", prompt: "p", sources: [] } }).success]).toEqual([undefined, undefined, true]);
  });

  it.each([
    ["higher reported charge on success", { create: { status: "completed", result_url: "https://d1.cloudfront.net/r.png", credits: 9 } }, "success", 9, 9],
    ["bad result URL keeps charge", { create: { status: "completed", result_url: "https://evil.example.com/r.png", credits: 3 } }, "failure", 3, 3],
    ["nonzero exit with valid job keeps charge", { createExit: 1, createRaw: JSON.stringify([{ status: "failed", credits: 9 }]) }, "failure", 9, 9],
    ["nonzero exit without charge keeps reservation", { createExit: 1, createRaw: JSON.stringify([{ status: "failed" }]) }, "failure", null, 2],
    ["nonzero exit with garbage keeps reservation", { createExit: 1, createRaw: "Error: {not json" }, "failure", null, 2],
    ["nonzero exit over output cap keeps reservation", { createExit: 1, createBig: 2 << 20 }, "failure", null, 2],
  ])("Higgsfield ledger: %s", async (_name, spec, status, charged, delta) => {
    withFakeHiggsfield(); fetchPng(); writeFileSync(fakeReply, JSON.stringify({ cost: 2, ...spec }));
    const before = spent(), r = await start({ maxCredits: 2 });
    expect(r.status).toBe(202); await settleJobs();
    const job = await getJob(r.body.job!.id);
    expect([job.status, job.chargedCredits ?? null, spent() - before]).toEqual([status, charged, delta]);
  });

  it("handles mock pricing, Kie fixed pricing/unreported charge, options route, rules, canvas creation & models", async () => {
    expect(process.env.STASH_HIGGSFIELD_BIN).toBe(NO_CLI);
    process.env.STASH_MOCK_GEN_CREDITS = "0"; process.env.STASH_GEN_DAILY_CAP = "0";
    for (const resolution of ["1k", "2k", "4k"]) expect(GenEstimateSchema.parse((await estimate({ resolution })).body.estimate)).toMatchObject({ credits: 0, allowed: true, resolution });
    expect((await start({ resolution: "4k", maxCredits: 0 })).status).toBe(202);

    process.env.STASH_MOCK_GEN_CREDITS = "1"; process.env.STASH_GEN_DAILY_CAP = "1000";
    expect(await Promise.all([{}, { resolution: "2k" }, { resolution: "4k" }, { model: "mock-image-hq", resolution: "2k", quality: "high" }].map(async (b) => GenEstimateSchema.parse((await estimate(b)).body.estimate).credits))).toEqual([1, 2, 3, 4]);

    process.env.STASH_GEN_PROVIDER = "kie"; process.env.KIE_API_KEY = "test-not-a-key"; process.env.STASH_KIE_POLL_MS = "100";
    expect(GenEstimateSchema.parse((await estimate({})).body.estimate)).toMatchObject({ provider: "kie", model: "google/nano-banana", credits: 4, livePrice: false, resolution: null, quality: null });
    for (const bad of [{ resolution: "1k" }, { quality: "high" }, { model: "google/nano-banana-edit" }, { mode: "remix", model: "google/nano-banana", sources: [{ itemId: "u_x" }] }, { mode: "remix", resolution: "2k", sources: [{ itemId: "u_x" }] }]) expect((await estimate(bad)).status).toBe(422);
    expect(KIE_TABLE.models.map((m) => m.modes)).toEqual([["generate"], ["remix"]]);

    vi.stubGlobal("fetch", vi.fn(async (u: unknown) => {
      const url = String(u);
      if (url.endsWith("/jobs/createTask")) return Response.json({ code: 200, data: { taskId: "t1" } });
      if (url.includes("/jobs/recordInfo")) return Response.json({ code: 200, data: { state: "success", resultJson: JSON.stringify({ resultUrls: ["https://tempfile.aiquickdraw.com/r.png"] }) } });
      return new Response(new Uint8Array(solidPng(32, 32, [1, 2, 3])));
    }));
    const beforeKie = spent(), kr = await start({ maxCredits: 4 });
    expect(kr.status).toBe(202); await settleJobs();
    const kj = await getJob(kr.body.job!.id);
    expect(kj).toMatchObject({ status: "success", provider: "kie", credits: 4 });
    expect([kj.chargedCredits ?? null, spent() - beforeKie]).toEqual([null, 4]);

    process.env.STASH_GEN_PROVIDER = "mock";
    const opt = GenOptionsResponseSchema.parse(await (await optionsRoute.GET(new Request(`${BASE}/api/generate/options`))).json()).options;
    expect(opt.models.map((m) => m.id)).toEqual(MOCK_TABLE.models.map((m) => m.id));
    expect(JSON.stringify(opt)).not.toMatch(/credits|aspects|fixed|batch_size/);
    expect((await optionsRoute.GET(new Request(`${BASE}/api/generate/options`, { headers: { origin: "https://evil.example" } }))).status).toBe(403);
    expect((await optionsRoute.OPTIONS(new Request(`${BASE}/api/generate/options`, { method: "OPTIONS" }))).status).toBe((await estimateRoute.OPTIONS(new Request(`${BASE}/api/generate/estimate`, { method: "OPTIONS" }))).status);

    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const rule = generationOptionsRule();
    for (const m of HIGGSFIELD_TABLE.models) expect(rule).toContain(m.id);
    expect(rule).toContain("gpt_image_2_6 (GPT Image 2.6; resolution 1k/2k/4k; quality low/medium/high/xhigh/max; generate only)");
    expect(rule).not.toMatch(/credit/i); expect(rule).toMatch(/cheapest only after comparing live estimates/);

    const { POST: canvasPost } = await import("@/app/api/canvases/route");
    for (const field of ["title", "name"]) expect((await canvasPost(post("/api/canvases", { [field]: "Test canvas" }))).status).toBe(201);
    expect((await import("@/agent-server/models")).agentModels().filter((m) => m.provider === "gpt")).toEqual([expect.objectContaining({ id: "gpt-6.3-astra", runner: "codex-cli" })]);
  });

  it("gates paid Run when STASH_GEN_PAID_RUN is not 1 while keeping estimates and mock open", async () => {
    delete process.env.STASH_GEN_PAID_RUN;
    const OFF = "Paid runs are off in this build. Estimates still work.", REQ = { mode: "generate" as const, prompt: "a red chair on grass", sources: [] };
    const jobRows = () => { const db = new DatabaseSync(process.env.STASH_DB!, { readOnly: true }); try { return (db.prepare("SELECT count(*) AS n FROM generation_jobs").get() as { n: number }).n; } finally { db.close(); } };
    const paidRunOf = async () => GenOptionsResponseSchema.parse(await (await optionsRoute.GET(new Request(`${BASE}/api/generate/options`))).json()).options.paidRun;

    withFakeHiggsfield();
    const hfEst = await estimate({}); expect(hfEst.status).toBe(200); rmSync(fakeLog, { force: true });
    const before = { spent: spent(), rows: jobRows() };
    const hfRun = await generate.POST(post("/api/generate", runBody(REQ, GenEstimateSchema.parse(hfEst.body.estimate))!));
    expect(hfRun.status).toBe(403); expect(await hfRun.json()).toMatchObject({ code: "paid_run_off", error: OFF });
    expect([{ spent: spent(), rows: jobRows() }, calls()]).toEqual([before, []]);

    process.env.STASH_GEN_PROVIDER = "kie"; process.env.KIE_API_KEY = "test-not-a-key";
    const kieBody = runBody(REQ, GenEstimateSchema.parse((await estimate({})).body.estimate))!, fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect((await generate.POST(post("/api/generate", kieBody))).status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.STASH_GEN_PROVIDER = "higgsfield"; expect(await paidRunOf()).toBe(false);
    process.env.STASH_GEN_PAID_RUN = "true"; expect(await paidRunOf()).toBe(false);
    process.env.STASH_GEN_PAID_RUN = "1"; expect(await paidRunOf()).toBe(true);
    delete process.env.STASH_GEN_PAID_RUN; process.env.STASH_GEN_PROVIDER = "mock";
    expect([await paidRunOf(), (await generate.POST(post("/api/generate", runBody(REQ, GenEstimateSchema.parse((await estimate({})).body.estimate))!))).status]).toEqual([true, 202]);
    const { paidRun: _p, ...old } = publicOptions(HIGGSFIELD_TABLE, true);
    expect(GenOptionsResponseSchema.parse({ options: old }).options.paidRun).toBe(false);
  });

  it.each([3, Number.NaN])("records provider charge %s and both image sizes on job and item", async (credits) => {
    process.env.STASH_GEN_DAILY_CAP = String(spent() + 2);
    const stub = vi.spyOn(mockProvider, "follow").mockResolvedValueOnce({ bytes: solidPng(2752, 1536, [1, 2, 3]), mime: "image/png", width: 2752, height: 1536, credits, model: "mock-image-1" });
    try {
      const r = await start({ width: 2048, height: 1152, resolution: "2k", maxCredits: 2 });
      expect(r.status).toBe(202); await settleJobs();
      const job = await getJob(r.body.job!.id), gen = getStore(fixtureScope()).getItem(job.itemId)?.provenance.generation;
      expect([gen?.chargedCredits, job.chargedCredits]).toEqual([Number.isNaN(credits) ? null : credits, Number.isNaN(credits) ? null : credits]);
      expect(job).toMatchObject({ width: 2048, height: 1152, resultWidth: 2752, resultHeight: 1536 });
      expect(gen).toMatchObject({ quotedCredits: 2, width: 2048, height: 1152, resultWidth: 2752, resultHeight: 1536 });
    } finally { stub.mockRestore(); }
  });
});

describe("estimate preview & chat estimate card emission", () => {
  it("preview mints no key, 600 previews never evict a held key, and rejects invalid preview flags", async () => {
    const REQ = { mode: "generate", prompt: "a red chair on grass", sources: [] } as const;
    const p = await estimate({ ...REQ, preview: true });
    expect(p.status).toBe(200); expect(p.body.estimate).not.toHaveProperty("approvalKey");
    const held = (await estimate(REQ)).body.estimate!;
    expect(held.approvalKey).toMatch(/^a_[0-9a-f]{32}$/);
    for (let i = 0; i < 600; i++) expect((await estimate({ ...REQ, prompt: `typing ${i}`, preview: true })).status).toBe(200);
    expect([await keyStatus(held.approvalKey!), (await estimate({ ...REQ, preview: true, replaces: held.approvalKey })).status, (await estimate({ ...REQ, preview: "yes" })).status]).toEqual(["unused", 400, 400]);
    expect((await generate.POST(post("/api/generate", runBody(REQ as never, held as never)!))).status).toBe(202);
    expect(await keyStatus(held.approvalKey!)).toBe("job");
  });

  it("keeps distinct cards for concurrent estimates and refuses stale or closing runs", async () => {
    const srv = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
      const out = req.url === "/api/generate/estimate" ? await estimateRoute.POST(new Request(`http://127.0.0.1:${(srv.address() as { port: number }).port}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: req.method === "POST" ? Buffer.concat(chunks) : undefined })) : new Response("not found", { status: 404 });
      res.writeHead(out.status, Object.fromEntries(out.headers)); res.end(Buffer.from(await out.arrayBuffer()));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const apiBase = `http://127.0.0.1:${(srv.address() as { port: number }).port}`, fakeClaude = join(dir, "fake-est-claude.mjs");
    writeFileSync(fakeClaude, `#!${process.execPath}
const args = process.argv.slice(2), env = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers.stash.env;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
emit({ type: "system", subtype: "init", session_id: "sess-1", tools: ["mcp__stash__estimate_generation"], mcp_servers: [{ name: "stash", status: "connected" }] });
emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "c1", name: "mcp__stash__estimate_generation", input: { mode: "generate", prompt: "First" } }] } });
await new Promise((r) => setTimeout(r, 40));
const postEst = (prompt) => fetch(env.STASH_API + "/generate/estimate", { method: "POST", headers: { "content-type": "application/json", "x-stash-agent-run": env.STASH_AGENT_RUN }, body: JSON.stringify({ mode: "generate", prompt, sources: [] }) }).then((r) => r.json());
const r1 = await postEst("First"), r2 = await postEst("Second");
emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "c2", name: "mcp__stash__estimate_generation", input: { mode: "generate", prompt: "Second" } }] } });
emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: JSON.stringify(r1) }] } });
emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c2", content: JSON.stringify(r2) }] } });
emit({ type: "result", subtype: "success", result: "Click Run on both cards." });
`, { mode: 0o755 });
    const prevBin = process.env.STASH_CLAUDE_BIN; process.env.STASH_CLAUDE_BIN = fakeClaude;
    try {
      const events: ChatEvent[] = [];
      for await (const e of runChat(fixtureScope(), { scope: { type: "library" }, message: "Generate two", context: { surface: "library", selectedNodeIds: [], itemIds: [] } }, { apiBase, signal: new AbortController().signal })) events.push(e);
      const estimates = events.filter((e): e is Extract<ChatEvent, { type: "estimate" }> => e.type === "estimate");
      expect(estimates.map((e) => e.callId)).toEqual(["c1", ""]);
      const cid = (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
      const refs = () => conversationRefMap(fixtureScope(), agentStore(fixtureScope()).listMessages(cid)).filter((r) => r.kind === "result");
      expect(new Set(refs().map((r) => r.n)).size).toBe(2);
      for (const e of estimates) expect((await generate.POST(post(`${apiBase}/api/generate`, runBody(e.request!, e.estimate)))).status).toBe(202);
      await settleJobs();
      const after = refs();
      expect([after.every((r) => r.status === "ready" && !!r.itemId), new Set(after.map((r) => r.itemId)).size]).toEqual([true, 2]);
    } finally {
      if (prevBin === undefined) delete process.env.STASH_CLAUDE_BIN; else process.env.STASH_CLAUDE_BIN = prevBin;
      await new Promise<void>((r) => srv.close(() => r()));
    }

    await expect(estimateForRequest(fixtureScope(), { mode: "generate", prompt: "Loose", sources: [] }, "r_0123456789abcdef0123456789abcdef")).rejects.toThrow(/not live: no estimate card was shown/);
    const runId = "r_" + "e".repeat(32), pushed: ChatEvent[] = [];
    const run = { runId, scope: "library", agentName: "chat.c_fixture", conversationId: "c_fixture", storeScope: fixtureScope(), allowGeneration: false, maxGenerations: 4, generations: 0, sourceItemIds: new Set<string>(), selectedNodeIds: [], closed: false, push: (e: ChatEvent) => void pushed.push(e) };
    agentGlobals().runs.set(runId, run);
    try {
      const pending = estimateForRequest(fixtureScope(), { mode: "generate", prompt: "Closing", sources: [] }, runId);
      run.closed = true;
      await expect(pending).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/not live: no estimate card was shown/) });
      expect(pushed).toEqual([]);
    } finally { agentGlobals().runs.delete(runId); void sleep; }
  });
});
