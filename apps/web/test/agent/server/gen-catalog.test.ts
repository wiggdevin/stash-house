// @vitest-environment node
import { rmSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GEN_MAX_SOURCES, GEN_PROMPT_MAX, GEN_SIDE_MAX, GEN_SIDE_MIN, GenOptionsSchema } from "@stash/schema";
import { post, sleep, tempStore, withApproval } from "./helpers";

const execCalls: string[][] = [];
vi.mock("node:child_process", async (orig) => ({
  ...(await orig<typeof import("node:child_process")>()),
  execFile: vi.fn((_bin: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
    execCalls.push([...args]);
    cb(null, args[1] === "cost" ? JSON.stringify({ credits: 1 }) : JSON.stringify([{ status: "failed", credits: 0 }]), "");
    return {} as never;
  }),
}));

const dir = tempStore("gen-catalog");
const { HIGGSFIELD_TABLE, MOCK_TABLE, ChoiceError, frameFit, normalizeChoice, pixelSize, publicOptions } = await import("@/agent-server/providers/options");
const higgsfield = await import("@/agent-server/providers/higgsfield");
const kie = await import("@/agent-server/providers/kie");
const { mockProvider } = await import("@/agent-server/providers/mock");
const { ProviderError } = await import("@/agent-server/providers/types");
const { generationOptionsRule } = await import("@/agent-server/runner");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const generateRoute = await import("@/app/api/generate/route");
const { settleJobs } = await import("@/agent-server/state");
const { TOOL_DESCRIPTIONS, TOOL_HANDLERS } = await import("@stash/agent/tools");

const PROMPT = "a red chair on grass", files = (n: number) => Array.from({ length: n }, (_, i) => `/abs/src-${i + 1}.png`), sig = () => new AbortController().signal;

beforeEach(() => { execCalls.length = 0; Object.assign(process.env, { STASH_GEN_PROVIDER: "mock", STASH_GEN_PAID_RUN: "1", STASH_GEN_DAILY_CAP: "1000" }); });
afterEach(async () => {
  await settleJobs(); process.env.STASH_GEN_PROVIDER = "mock";
  delete process.env.STASH_GEN_PAID_RUN; delete process.env.KIE_API_KEY; delete process.env.STASH_KIE_POLL_MS;
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("never reaches a real CLI: sentinel path and stubbed execFile", async () => {
  expect([process.env.STASH_HIGGSFIELD_BIN, vi.isMockFunction((await import("node:child_process")).execFile)]).toEqual(["/nonexistent/higgsfield-disabled-in-tests", true]);
});

const BASE_PUBLIC = {
  higgsfield: '{"provider":"higgsfield","paidRun":true,"livePrice":true,"defaults":{"generate":"nano_banana_2","remix":"nano_banana_2"},"models":[{"id":"nano_banana_2","label":"Nano Banana Pro","kind":"image","modes":["generate","remix"],"aliases":["nano_banana_pro"],"resolution":{"values":["1k","2k","4k"],"default":"2k"},"quality":null,"maxSources":4},{"id":"nano_banana_2_lite","label":"Nano Banana 2 Lite","kind":"image","modes":["generate","remix"],"resolution":{"values":["1k"],"default":"1k"},"quality":null,"maxSources":4},{"id":"nano_banana_3","label":"Nano Banana 3","kind":"image","modes":["generate"],"resolution":{"values":["1k","2k","4k"],"default":"1k"},"quality":null,"maxSources":0},{"id":"gpt_image_2","label":"GPT Image 2","kind":"image","modes":["generate","remix"],"resolution":{"values":["1k","2k","4k"],"default":"2k"},"quality":{"values":["low","medium","high"],"default":"high"},"maxSources":4},{"id":"gpt_image_2_6","label":"GPT Image 2.6","kind":"image","modes":["generate"],"resolution":{"values":["1k","2k","4k"],"default":"1k"},"quality":{"values":["low","medium","high","xhigh","max"],"default":"low"},"maxSources":0},{"id":"text2image_soul_v2","label":"Higgsfield Soul 2.0","kind":"image","modes":["generate","remix"],"resolution":null,"quality":{"values":["1.5k","2k"],"default":"2k","level":true},"maxSources":1}]}',
  mock: '{"provider":"mock","paidRun":true,"livePrice":true,"defaults":{"generate":"mock-image-1","remix":"mock-image-1"},"models":[{"id":"mock-image-1","label":"Mock image","kind":"image","modes":["generate","remix"],"resolution":{"values":["1k","2k","4k"],"default":"1k"},"quality":null,"maxSources":4},{"id":"mock-image-hq","label":"Mock image HQ","kind":"image","modes":["generate","remix"],"resolution":{"values":["1k","2k"],"default":"1k"},"quality":{"values":["low","high"],"default":"low"},"maxSources":4},{"id":"mock-image-lite","label":"Mock image lite","kind":"image","modes":["generate","remix"],"resolution":{"values":["1k"],"default":"1k"},"quality":null,"maxSources":1}]}',
  kie: '{"provider":"kie","paidRun":false,"livePrice":false,"defaults":{"generate":"google/nano-banana","remix":"google/nano-banana-edit"},"models":[{"id":"google/nano-banana","label":"Nano Banana (Kie)","kind":"image","modes":["generate"],"resolution":null,"quality":null,"maxSources":0},{"id":"google/nano-banana-edit","label":"Nano Banana edit (Kie)","kind":"image","modes":["remix"],"resolution":null,"quality":null,"maxSources":4}]}',
};

describe("catalog declarations & publicOptions", () => {
  it("declares limits, slots, settings, aspects, modes, fixed flags, and publicOptions", () => {
    expect([GEN_PROMPT_MAX, GEN_SIDE_MIN, GEN_SIDE_MAX, GEN_MAX_SOURCES]).toEqual([4000, 256, 4096, 4]);
    for (const t of [HIGGSFIELD_TABLE, MOCK_TABLE, kie.KIE_TABLE]) for (const m of t.models) {
      expect(m.kind, m.id).toBe("image");
      expect(m.limits, m.id).toEqual({ promptMax: GEN_PROMPT_MAX, sourcesMax: m.maxSources, sideMin: GEN_SIDE_MIN, sideMax: GEN_SIDE_MAX, ...(m.id === "google/nano-banana-edit" ? { sourceBytesMax: kie.KIE_SOURCE_MAX_BYTES } : {}) });
      expect(m.maxSources, m.id).toBeLessThanOrEqual(GEN_MAX_SOURCES);
      expect(m.slots.find((s) => s.id === "prompt"), m.id).toEqual({ id: "prompt", label: "Prompt", max: 1, requiredIn: m.modes });
      expect(m.slots.find((s) => s.id === "sources"), m.id).toEqual(m.maxSources ? { id: "sources", label: "Source images", max: m.maxSources, requiredIn: m.modes.filter((x) => x === "remix") } : undefined);
      const s = (id: string) => m.settings.find((x) => x.id === id);
      expect(m.resolution && { values: m.resolution.values, default: m.resolution.default }, m.id).toEqual(s("resolution") ? { values: s("resolution")!.values, default: s("resolution")!.default } : null);
      expect(m.quality?.values ?? null, m.id).toEqual(s("quality")?.values ?? null);
    }
    const NB = "1:1 3:2 2:3 4:3 3:4 4:5 5:4 9:16 16:9 21:9", GPT = "1:1 4:3 3:4 16:9 21:9 9:16 3:2 2:3 4:5 5:4";
    expect(Object.fromEntries(HIGGSFIELD_TABLE.models.map((m) => [m.id, [m.modes.join("/"), m.aspects.join(" "), m.fixed, m.maxSources, m.settings.map((s) => [s.id, s.label, s.values.join("/"), s.default, s.level ?? false])]]))).toEqual({
      nano_banana_2: ["generate/remix", NB, {}, 4, [["resolution", "Level", "1k/2k/4k", "2k", true]]],
      nano_banana_2_lite: ["generate/remix", NB, { thinking: "HIGH" }, 4, [["resolution", "Level", "1k", "1k", true]]],
      nano_banana_3: ["generate", NB, { batch_size: "1", output_format: "png", thinking_level: "medium" }, 0, [["resolution", "Level", "1k/2k/4k", "1k", true]]],
      gpt_image_2: ["generate/remix", GPT, {}, 4, [["resolution", "Level", "1k/2k/4k", "2k", true], ["quality", "Quality", "low/medium/high", "high", false]]],
      gpt_image_2_6: ["generate", GPT, { batch_size: "1", output_format: "png" }, 0, [["resolution", "Level", "1k/2k/4k", "1k", true], ["quality", "Quality", "low/medium/high/xhigh/max", "low", false]]],
      text2image_soul_v2: ["generate/remix", "1:1 16:9 9:16 4:3 3:4 3:2 2:3", {}, 1, [["quality", "Level", "1.5k/2k", "2k", true]]],
    });
    expect(kie.KIE_TABLE.models.map((m) => [m.fixed, m.settings])).toEqual([[{ output_format: "png" }, []], [{ output_format: "png" }, []]]);

    const strip = (o: ReturnType<typeof publicOptions>) => ({ ...o, models: o.models.map(({ settings: _s, slots: _l, limits: _m, ...rest }) => rest) });
    for (const [table, paid, base] of [[HIGGSFIELD_TABLE, true, BASE_PUBLIC.higgsfield], [MOCK_TABLE, true, BASE_PUBLIC.mock], [kie.KIE_TABLE, false, BASE_PUBLIC.kie]] as const) {
      const out = publicOptions(table, paid);
      expect(JSON.stringify(strip(out))).toBe(base);
      out.models.forEach((m, i) => {
        const entry = table.models[i]!;
        expect({ settings: m.settings, slots: m.slots, limits: m.limits }, m.id).toEqual({ settings: entry.settings, slots: entry.slots, limits: entry.limits });
        expect(Object.keys(m)).not.toContain("aspects"); expect(Object.keys(m)).not.toContain("fixed");
      });
      expect(GenOptionsSchema.parse(JSON.parse(JSON.stringify(out)))).toEqual(JSON.parse(JSON.stringify(out)));
    }
  });
});

describe("request checks & frame sizing", () => {
  it.each<[string, Record<string, unknown>, RegExp]>([
    ["unknown model", { model: "seedance_2_0" }, /^seedance_2_0 is not an image model higgsfield offers here$/],
    ["unsupported mode", { mode: "remix", model: "gpt_image_2_6", sources: [{ itemId: "u_x" }] }, /^GPT Image 2\.6 cannot remix$/],
    ["level on no-res model", { model: "text2image_soul_v2", resolution: "2k" }, /^Higgsfield Soul 2\.0 has no level to choose$/],
    ["quality on no-qual model", { model: "nano_banana_3", quality: "high" }, /^Nano Banana 3 has no quality to choose$/],
    ["unknown resolution", { model: "nano_banana_2_lite", resolution: "2k" }, /^Nano Banana 2 Lite has no resolution 2k$/],
    ["unknown quality", { model: "gpt_image_2", quality: "xhigh" }, /^GPT Image 2 has no quality xhigh$/],
    ["too many sources", { mode: "remix", model: "text2image_soul_v2", sources: [{ itemId: "u_a" }, { itemId: "u_b" }] }, /^Higgsfield Soul 2\.0 takes at most 1 source image$/],
    ["sources on 0-source model", { model: "nano_banana_3", sources: [{ itemId: "u_a" }] }, /^Nano Banana 3 takes no source images$/],
  ])("higgsfield refuses %s with 422 before execFile", async (_n, body, message) => {
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const req = { mode: "generate", prompt: PROMPT, ...body }, e = await estimateRoute.POST(post("/api/generate/estimate", req));
    expect(e.status).toBe(422); expect(((await e.json()) as { error: string }).error).toMatch(message);
    expect([(await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })))).status, execCalls]).toEqual([422, []]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["empty prompt", { prompt: "  " }], ["long prompt", { prompt: "x".repeat(GEN_PROMPT_MAX + 1) }],
    ["too many sources", { sources: Array.from({ length: GEN_MAX_SOURCES + 1 }, (_, i) => ({ itemId: `u_${i}` })) }],
    ["remix without source", { mode: "remix", sources: [] }], ["long resolution", { resolution: "x".repeat(21) }],
    ["width under min", { width: GEN_SIDE_MIN - 1, height: 512 }], ["height over max", { width: 512, height: GEN_SIDE_MAX + 1 }],
  ])("schema refuses %s with 400 before execFile", async (_n, body) => {
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const req = { mode: "generate", prompt: PROMPT, ...body };
    expect([(await estimateRoute.POST(post("/api/generate/estimate", req))).status, (await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })))).status, execCalls]).toEqual([400, 400, []]);
  });

  it("refuses mock/kie invalid inputs before provider calls and chooses nearest aspect + frame level", async () => {
    const fetchSpy = vi.fn(async () => { throw new Error("no network"); }); vi.stubGlobal("fetch", fetchSpy);
    process.env.STASH_GEN_PROVIDER = "kie";
    const req = { mode: "generate", prompt: PROMPT, sources: [{ itemId: "u_x" }] };
    expect([((await (await estimateRoute.POST(post("/api/generate/estimate", req))).json()) as { code: string }).code, ((await (await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })))).json()) as { code: string }).code]).toEqual(["references_unsupported", "references_unsupported"]);
    const big = join(dir, "big.png"); writeFileSync(big, ""); truncateSync(big, kie.KIE_SOURCE_MAX_BYTES + 1);
    process.env.KIE_API_KEY = "test-key-not-real";
    await expect(kie.kieProvider.run({ mode: "remix", prompt: PROMPT, choice: { model: "google/nano-banana-edit", resolution: null, quality: null, aspect: "16:9", sourceCount: 1 }, sourceFiles: [big], signal: sig() })).rejects.toMatchObject({ code: "provider_rejected", message: "source image is too large for Kie" });
    expect(fetchSpy).not.toHaveBeenCalled();

    process.env.STASH_GEN_PROVIDER = "mock";
    const spies = [vi.spyOn(mockProvider, "estimate"), vi.spyOn(mockProvider, "run"), vi.spyOn(mockProvider, "submit"), vi.spyOn(mockProvider, "follow")];
    for (const body of [{ model: "nano_banana_2" }, { model: "mock-image-lite", resolution: "2k" }, { quality: "high" }, { mode: "remix", model: "mock-image-lite", sources: [{ itemId: "u_a" }, { itemId: "u_b" }] }]) {
      const mreq = { mode: "generate", prompt: PROMPT, ...body };
      expect([(await estimateRoute.POST(post("/api/generate/estimate", mreq))).status, (await generateRoute.POST(post("/api/generate", await withApproval({ ...mreq, maxCredits: 100 })))).status]).toEqual([422, 422]);
    }
    for (const s of spies) expect(s).not.toHaveBeenCalled();

    expect(() => normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nope", sourceCount: 0 })).toThrow(ChoiceError);
    expect([normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "text2image_soul_v2", width: 2100, height: 900, sourceCount: 0 }).aspect, normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_2", width: 2100, height: 900, sourceCount: 0 }).aspect]).toEqual(["16:9", "21:9"]);

    const frame = { width: 1920, height: 1080 }, mc = normalizeChoice(MOCK_TABLE, "generate", { frame, sourceCount: 0 }), huge = { width: 7000, height: 3000 }, hc = normalizeChoice(MOCK_TABLE, "generate", { frame: huge, sourceCount: 0 });
    expect(mc).toMatchObject({ model: "mock-image-1", resolution: "2k", aspect: "16:9" });
    expect([pixelSize(MOCK_TABLE, mc), frameFit(MOCK_TABLE, mc, frame), frameFit(MOCK_TABLE, normalizeChoice(MOCK_TABLE, "generate", { resolution: "1k", frame, sourceCount: 0 }), frame), frameFit(MOCK_TABLE, normalizeChoice(MOCK_TABLE, "generate", { frame: { width: 1000, height: 1400 }, sourceCount: 0 }), { width: 1000, height: 1400 })]).toEqual([{ width: 2048, height: 1152 }, { crop: false, smaller: false }, { crop: false, smaller: true }, { crop: true, smaller: false }]);
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_3", frame, sourceCount: 0 })).toEqual({ model: "nano_banana_3", resolution: "2k", quality: null, aspect: "16:9", sourceCount: 0 });
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_3", resolution: "1k", frame, sourceCount: 0 }).resolution).toBe("1k");
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "text2image_soul_v2", frame: { width: 3000, height: 3000 }, sourceCount: 0 })).toMatchObject({ quality: "2k", aspect: "1:1" });
    expect([hc.resolution, frameFit(MOCK_TABLE, hc, huge).smaller]).toEqual(["4k", true]);
    const r = await mockProvider.run({ mode: "generate", prompt: "x", choice: { model: "mock-image-1", resolution: "2k", quality: null, aspect: "16:9", sourceCount: 0 }, width: 2048, height: 1152, sourceFiles: [], signal: sig() });
    expect([r.width, r.height]).toEqual([2048, 1152]);
  });
});

describe("provider argument pins & estimate tool notes", () => {
  const NB = ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"], GPT = ["1:1", "4:3", "3:4", "16:9", "21:9", "9:16", "3:2", "2:3", "4:5", "5:4"];
  const SPECS: Record<string, { modes: ("generate" | "remix")[]; res: (string | null)[]; qual: (string | null)[]; aspects: string[]; fixed: string[] }> = {
    nano_banana_2: { modes: ["generate", "remix"], res: ["1k", "2k", "4k"], qual: [null], aspects: NB, fixed: [] },
    nano_banana_2_lite: { modes: ["generate", "remix"], res: ["1k"], qual: [null], aspects: NB, fixed: ["--thinking=HIGH"] },
    nano_banana_3: { modes: ["generate"], res: ["1k", "2k", "4k"], qual: [null], aspects: NB, fixed: ["--batch_size=1", "--output_format=png", "--thinking_level=medium"] },
    gpt_image_2: { modes: ["generate", "remix"], res: ["1k", "2k", "4k"], qual: ["low", "medium", "high"], aspects: GPT, fixed: [] },
    gpt_image_2_6: { modes: ["generate"], res: ["1k", "2k", "4k"], qual: ["low", "medium", "high", "xhigh", "max"], aspects: GPT, fixed: ["--batch_size=1", "--output_format=png"] },
    text2image_soul_v2: { modes: ["generate", "remix"], res: [null], qual: ["1.5k", "2k"], aspects: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3"], fixed: [] },
  };

  it("pins all 468 Higgsfield cost/create argv cases and verifies provider sends identical argv", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network"); }));
    let count = 0;
    for (const [id, spec] of Object.entries(SPECS)) for (const mode of spec.modes) for (const resolution of spec.res) for (const quality of spec.qual) for (const aspect of spec.aspects) {
      const sourceCount = mode === "remix" ? (id === "text2image_soul_v2" ? 1 : 2) : 0, choice = { model: id, resolution, quality, aspect, sourceCount };
      const shared = [id, `--prompt=${PROMPT}`, `--aspect_ratio=${aspect}`, ...(resolution ? [`--resolution=${resolution}`] : []), ...(quality ? [`--quality=${quality}`] : []), ...spec.fixed];
      const costArgv = ["generate", "cost", ...shared, "--json"], createArgv = ["generate", "create", ...shared, ...files(sourceCount).map((f) => `--image=${f}`), "--wait", "--wait-timeout", "5m", "--json"];
      expect([higgsfield.higgsfieldCommand("cost", PROMPT, choice, files(sourceCount)), higgsfield.higgsfieldCommand("create", PROMPT, choice, files(sourceCount))]).toEqual([costArgv, createArgv]);
      execCalls.length = 0;
      await higgsfield.higgsfieldProvider.estimate({ mode, prompt: PROMPT, choice });
      await higgsfield.higgsfieldProvider.run({ mode, prompt: PROMPT, choice, sourceFiles: files(sourceCount), signal: sig() }).catch(() => undefined);
      expect(execCalls).toEqual([costArgv, createArgv]); count++;
    }
    expect(count).toBe(468);
    expect(higgsfield.higgsfieldCommand("cost", PROMPT, { model: "nano_banana_2", resolution: "2k", quality: null, aspect: "1:1", sourceCount: 4 }, files(4)).some((a) => a.startsWith("--image"))).toBe(false);
    expect(higgsfield.higgsfieldCommand("create", PROMPT, { model: "nano_banana_2", resolution: "2k", quality: null, aspect: "1:1", sourceCount: 4 }, files(4)).filter((a) => a.startsWith("--image="))).toHaveLength(4);
    for (const model of ["nano_banana_pro", "seedance_2_0"]) expect(() => higgsfield.higgsfieldCommand("cost", PROMPT, { model, resolution: "2k", quality: null, aspect: "1:1", sourceCount: 0 }, [])).toThrowError(expect.objectContaining({ code: "provider_rejected", beforeSubmit: true }));
  });

  it("pins Kie createTask payloads, receipts, follow-only behavior, and estimate tool notes", async () => {
    const src = join(dir, "s.png"); writeFileSync(src, "png"); process.env.KIE_API_KEY = "test-key-not-real";
    for (const m of kie.KIE_TABLE.models) for (const mode of m.modes) {
      for (const aspect of m.aspects) {
        const choice = { model: m.id, resolution: null, quality: null, aspect, sourceCount: mode === "remix" ? 1 : 0 };
        expect(JSON.stringify({ model: m.id, input: kie.kieInput(PROMPT, choice, mode === "remix" ? ["https://tempfile.redpandaai.co/x.png"] : null) })).toBe(JSON.stringify({ model: m.id, input: { prompt: PROMPT, aspect_ratio: aspect, output_format: "png", ...(mode === "remix" ? { image_urls: ["https://tempfile.redpandaai.co/x.png"] } : {}) } }));
      }
      let body: unknown = null;
      vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        if (u.includes("file-stream-upload")) return Response.json({ code: 200, data: { downloadUrl: "https://tempfile.redpandaai.co/x.png" } });
        if (u.includes("createTask")) { body = JSON.parse(String(init!.body)); return Response.json({ code: 200, data: { taskId: "t1" } }); }
        if (u.includes("recordInfo")) return Response.json({ code: 200, data: { state: "fail" } });
        throw new Error(`unexpected ${u}`);
      }));
      await kie.kieProvider.run({ mode, prompt: PROMPT, choice: { model: m.id, resolution: null, quality: null, aspect: "16:9", sourceCount: mode === "remix" ? 1 : 0 }, sourceFiles: mode === "remix" ? [src] : [], signal: sig() }).catch(() => undefined);
      expect(body).toEqual({ model: m.id, input: { prompt: PROMPT, aspect_ratio: "16:9", output_format: "png", ...(mode === "remix" ? { image_urls: ["https://tempfile.redpandaai.co/x.png"] } : {}) } });
    }
    const calls: { url: string; method: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? "GET" });
      if (String(url).includes("/jobs/recordInfo?taskId=saved_task")) return Response.json({ code: 200, data: { state: "fail" } });
      throw new Error("unexpected");
    }));
    await expect(kie.kieProvider.follow("saved_task", { mode: "generate", prompt: PROMPT, choice: { model: kie.KIE_TABLE.defaults.generate, resolution: null, quality: null, aspect: "1:1", sourceCount: 0 }, signal: sig() })).rejects.toMatchObject({ code: "provider_rejected" });
    expect(calls).toEqual([{ url: `${kie.KIE_BASE}/jobs/recordInfo?taskId=saved_task`, method: "GET" }]);

    const minput = { mode: "generate" as const, prompt: PROMPT, choice: { model: "mock-image-1", resolution: null, quality: null, aspect: "1:1", sourceCount: 0 }, signal: sig() };
    for (const id of ["mock:x:::", "mock:x:1:1:bad", "mock:x:1:1:ok:extra"]) await expect(mockProvider.follow(id, minput)).rejects.toMatchObject({ code: "provider_error", message: "invalid mock receipt" });

    expect(generationOptionsRule()).toMatch(/default model and level unless the user names one/);
    expect(generationOptionsRule()).not.toMatch(/lowest level/);
    expect(TOOL_DESCRIPTIONS.estimate_generation).toMatch(/frameId/);
    const text = (await TOOL_HANDLERS.estimate_generation({ config: { agentName: "chat", scope: { type: "library" }, context: { surface: "library" }, allowGeneration: false, maxGenerations: 4 }, api: async () => Response.json({ estimate: { provider: "mock", model: "m", credits: 1, spentToday: 0, dailyCap: 20, allowed: true, reason: null, sendsMedia: [] } }), canvas: null, budget: { generations: 0, removals: 0 } } as never, { mode: "generate", prompt: "16:9 film still" } as never)) as string;
    expect(text).not.toMatch(/generationsLeft/);
    const out = JSON.parse(text.slice(text.indexOf("\n") + 1)) as { estimate: unknown; note: string };
    expect(out.estimate).toMatchObject({ credits: 1 });
    for (const re of [/from the frame, else from aspect, else from the first source/, /aspect ratio/, /widescreen/, /letterbox/, /border/]) expect(out.note).toMatch(re);
  });
});

describe("Kie internal timeout & abort handling", () => {
  const src = join(dir, "kie-src.png"); writeFileSync(src, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const remix = { model: kie.KIE_REMIX_MODEL, resolution: null, quality: null, aspect: "1:1", sourceCount: 1 }, generate = { model: kie.KIE_GENERATE_MODEL, resolution: null, quality: null, aspect: "1:1", sourceCount: 0 };
  const noHeaders = (_u: unknown, init?: RequestInit) => new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
  const stalledBody = (_u: unknown, init?: RequestInit) => Promise.resolve(new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("{")); init?.signal?.addEventListener("abort", () => c.error(init.signal!.reason)); } }), { status: 200, headers: { "content-type": "application/json" } }));

  let fire: () => void = () => undefined;
  beforeEach(() => {
    process.env.KIE_API_KEY = "test-key-not-real"; process.env.STASH_KIE_POLL_MS = "100";
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => { const c = new AbortController(); fire = () => c.abort(new DOMException("The operation timed out.", "TimeoutError")); return c.signal; });
  });

  it.each([
    ["upload no headers", () => kie.kieProvider.submit({ mode: "remix", prompt: "p", choice: remix, sourceFiles: [src], signal: sig() }), noHeaders, true],
    ["upload stalled body", () => kie.kieProvider.submit({ mode: "remix", prompt: "p", choice: remix, sourceFiles: [src], signal: sig() }), stalledBody, true],
    ["createTask stalled body", () => kie.kieProvider.submit({ mode: "generate", prompt: "p", choice: generate, sourceFiles: [], signal: sig() }), stalledBody, false],
    ["recordInfo stalled body", () => kie.kieProvider.follow("task_1", { mode: "generate", prompt: "p", choice: generate, signal: sig() }), stalledBody, false],
  ])("maps %s to provider_timeout (beforeSubmit=%s)", async (_name, fn, stub, beforeSubmit) => {
    const fetchStub = vi.fn(stub); vi.stubGlobal("fetch", fetchStub);
    const run = fn().then(() => null, (e: unknown) => e as InstanceType<typeof ProviderError>);
    while (!fetchStub.mock.calls.length) await sleep(5);
    await sleep(20); fire();
    const e = await run;
    expect(e).toBeInstanceOf(ProviderError);
    expect({ code: e!.code, beforeSubmit: e!.beforeSubmit }).toEqual({ code: "provider_timeout", beforeSubmit });
  });

  it("maps user abort to canceled and oversized body to provider_error", async () => {
    const user = new AbortController(), f = vi.fn(noHeaders); vi.stubGlobal("fetch", f);
    const run = kie.kieProvider.submit({ mode: "remix", prompt: "p", choice: remix, sourceFiles: [src], signal: user.signal }).then(() => null, (e: unknown) => e as InstanceType<typeof ProviderError>);
    while (!f.mock.calls.length) await sleep(5);
    user.abort(); expect((await run)?.code).toBe("canceled");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("x".repeat((1 << 20) + 1), { status: 200 }))));
    const big = await kie.kieProvider.submit({ mode: "generate", prompt: "p", choice: generate, sourceFiles: [], signal: sig() }).then(() => null, (e: unknown) => e as InstanceType<typeof ProviderError>);
    expect({ code: big?.code, message: big?.message }).toEqual({ code: "provider_error", message: "Kie response too large" });
  });
});
