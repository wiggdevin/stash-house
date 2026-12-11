// @vitest-environment node
/**
 * W2-1a: one model catalog, one request check, provider arguments pinned.
 *
 * 1. Each catalog entry declares media kind, modes, input slots, settings, aspects, limits and pinned flags; every
 *    declared limit is the one the code enforces today. publicOptions sends exactly what it sent on the base code
 *    (ec6f1810; raw JSON captured there, below), plus settings, slots and limits since W2-1b.
 * 2. Every refusal the request check has today happens before any provider call.
 * 3. The exact `generate cost` and `generate create` argv for every Higgsfield model x mode x level x quality x aspect,
 *    captured on the base code by value (PINS), comes from one pure builder, and the provider sends exactly it. Kie's
 *    createTask input likewise.
 * 4. The estimate_generation result tells the model that shape comes from the frame and the aspect setting.
 *
 * No process is spawned: `node:child_process` execFile is stubbed (it records argv and answers canned JSON), and the
 * vitest setting keeps STASH_HIGGSFIELD_BIN at a missing binary. fetch is stubbed where a provider would use it.
 */
import { mkdtempSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GEN_MAX_SOURCES, GEN_PROMPT_MAX, GEN_SIDE_MAX, GEN_SIDE_MIN, GenOptionsSchema } from "@stash/schema";
import { post, tempStore, withApproval } from "./helpers";

const execCalls: string[][] = [];
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  return {
    ...real,
    execFile: vi.fn((_bin: string, args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      execCalls.push([...args]);
      // cost: a price; create: a job that did not complete, so no result download is tried.
      cb(null, args[1] === "cost" ? JSON.stringify({ credits: 1 }) : JSON.stringify([{ status: "failed", credits: 0 }]), "");
      return {} as never;
    }),
  };
});

tempStore("gen-catalog");
const options = await import("@/agent-server/providers/options");
const { HIGGSFIELD_TABLE, MOCK_TABLE, normalizeChoice, publicOptions, ChoiceError } = options;
const higgsfield = await import("@/agent-server/providers/higgsfield");
const kie = await import("@/agent-server/providers/kie");
const { mockProvider } = await import("@/agent-server/providers/mock");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const generateRoute = await import("@/app/api/generate/route");
const { settleJobs } = await import("@/agent-server/state");
const { TOOL_HANDLERS } = await import("@stash/agent/tools");

const PROMPT = "a red chair on grass";
const files = (n: number) => Array.from({ length: n }, (_, i) => `/abs/src-${i + 1}.png`);
const sig = () => new AbortController().signal;

beforeEach(() => {
  execCalls.length = 0;
  process.env.STASH_GEN_PROVIDER = "mock";
  process.env.STASH_GEN_PAID_RUN = "1";
  process.env.STASH_GEN_DAILY_CAP = "1000";
});
afterEach(async () => {
  await settleJobs();
  process.env.STASH_GEN_PROVIDER = "mock";
  delete process.env.STASH_GEN_PAID_RUN;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("never reaches a real CLI: the binary setting is the missing sentinel and execFile is the stub", async () => {
  expect(process.env.STASH_HIGGSFIELD_BIN).toBe("/nonexistent/higgsfield-disabled-in-tests");
  const cp = await import("node:child_process");
  expect(vi.isMockFunction(cp.execFile)).toBe(true);
});

// ---- 1. the catalog

/** publicOptions(...) as JSON on the base code (ec6f1810), captured by .tmp/capture-base.test.ts. */
const BASE_PUBLIC = {
  higgsfield: "{\"provider\":\"higgsfield\",\"paidRun\":true,\"livePrice\":true,\"defaults\":{\"generate\":\"nano_banana_2\",\"remix\":\"nano_banana_2\"},\"models\":[{\"id\":\"nano_banana_2\",\"label\":\"Nano Banana Pro\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"aliases\":[\"nano_banana_pro\"],\"resolution\":{\"values\":[\"1k\",\"2k\",\"4k\"],\"default\":\"2k\"},\"quality\":null,\"maxSources\":4},{\"id\":\"nano_banana_2_lite\",\"label\":\"Nano Banana 2 Lite\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"resolution\":{\"values\":[\"1k\"],\"default\":\"1k\"},\"quality\":null,\"maxSources\":4},{\"id\":\"nano_banana_3\",\"label\":\"Nano Banana 3\",\"kind\":\"image\",\"modes\":[\"generate\"],\"resolution\":{\"values\":[\"1k\",\"2k\",\"4k\"],\"default\":\"1k\"},\"quality\":null,\"maxSources\":0},{\"id\":\"gpt_image_2\",\"label\":\"GPT Image 2\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"resolution\":{\"values\":[\"1k\",\"2k\",\"4k\"],\"default\":\"2k\"},\"quality\":{\"values\":[\"low\",\"medium\",\"high\"],\"default\":\"high\"},\"maxSources\":4},{\"id\":\"gpt_image_2_6\",\"label\":\"GPT Image 2.6\",\"kind\":\"image\",\"modes\":[\"generate\"],\"resolution\":{\"values\":[\"1k\",\"2k\",\"4k\"],\"default\":\"1k\"},\"quality\":{\"values\":[\"low\",\"medium\",\"high\",\"xhigh\",\"max\"],\"default\":\"low\"},\"maxSources\":0},{\"id\":\"text2image_soul_v2\",\"label\":\"Higgsfield Soul 2.0\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"resolution\":null,\"quality\":{\"values\":[\"1.5k\",\"2k\"],\"default\":\"2k\",\"level\":true},\"maxSources\":1}]}",
  mock: "{\"provider\":\"mock\",\"paidRun\":true,\"livePrice\":true,\"defaults\":{\"generate\":\"mock-image-1\",\"remix\":\"mock-image-1\"},\"models\":[{\"id\":\"mock-image-1\",\"label\":\"Mock image\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"resolution\":{\"values\":[\"1k\",\"2k\",\"4k\"],\"default\":\"1k\"},\"quality\":null,\"maxSources\":4},{\"id\":\"mock-image-hq\",\"label\":\"Mock image HQ\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"resolution\":{\"values\":[\"1k\",\"2k\"],\"default\":\"1k\"},\"quality\":{\"values\":[\"low\",\"high\"],\"default\":\"low\"},\"maxSources\":4},{\"id\":\"mock-image-lite\",\"label\":\"Mock image lite\",\"kind\":\"image\",\"modes\":[\"generate\",\"remix\"],\"resolution\":{\"values\":[\"1k\"],\"default\":\"1k\"},\"quality\":null,\"maxSources\":1}]}",
  kie: "{\"provider\":\"kie\",\"paidRun\":false,\"livePrice\":false,\"defaults\":{\"generate\":\"google/nano-banana\",\"remix\":\"google/nano-banana-edit\"},\"models\":[{\"id\":\"google/nano-banana\",\"label\":\"Nano Banana (Kie)\",\"kind\":\"image\",\"modes\":[\"generate\"],\"resolution\":null,\"quality\":null,\"maxSources\":0},{\"id\":\"google/nano-banana-edit\",\"label\":\"Nano Banana edit (Kie)\",\"kind\":\"image\",\"modes\":[\"remix\"],\"resolution\":null,\"quality\":null,\"maxSources\":4}]}",
};

describe("1. each model declares slots, settings, aspects and limits", () => {
  const tables = [HIGGSFIELD_TABLE, MOCK_TABLE, kie.KIE_TABLE];

  it("limits are the ones the code enforces today (schema constants), per model", () => {
    for (const t of tables)
      for (const m of t.models) {
        expect(m.kind, m.id).toBe("image");
        expect(m.limits, m.id).toEqual({ promptMax: GEN_PROMPT_MAX, sourcesMax: m.maxSources, sideMin: GEN_SIDE_MIN, sideMax: GEN_SIDE_MAX, ...(m.id === "google/nano-banana-edit" ? { sourceBytesMax: kie.KIE_SOURCE_MAX_BYTES } : {}) });
        expect(m.maxSources, m.id).toBeLessThanOrEqual(GEN_MAX_SOURCES);
      }
    expect([GEN_PROMPT_MAX, GEN_SIDE_MIN, GEN_SIDE_MAX, GEN_MAX_SOURCES]).toEqual([4000, 256, 4096, 4]);
  });

  it("slots: a prompt always; source images up to maxSources, needed in remix only; no frame slots yet", () => {
    for (const t of tables)
      for (const m of t.models) {
        const prompt = m.slots.find((s) => s.id === "prompt");
        expect(prompt, m.id).toEqual({ id: "prompt", label: "Prompt", max: 1, requiredIn: m.modes });
        const src = m.slots.find((s) => s.id === "sources");
        if (m.maxSources === 0) expect(src, m.id).toBeUndefined();
        else expect(src, m.id).toEqual({ id: "sources", label: "Source images", max: m.maxSources, requiredIn: m.modes.filter((x) => x === "remix") });
        expect(m.slots.map((s) => s.id).filter((id) => id !== "prompt" && id !== "sources"), m.id).toEqual([]);
      }
  });

  it("settings are the level and quality the model offers, with their values and defaults, in flag order", () => {
    const view = (m: (typeof HIGGSFIELD_TABLE.models)[number]) => m.settings.map((s) => [s.id, s.label, s.values.join("/"), s.default, s.level ?? false]);
    expect(Object.fromEntries(HIGGSFIELD_TABLE.models.map((m) => [m.id, view(m)]))).toEqual({
      nano_banana_2: [["resolution", "Level", "1k/2k/4k", "2k", true]],
      nano_banana_2_lite: [["resolution", "Level", "1k", "1k", true]],
      nano_banana_3: [["resolution", "Level", "1k/2k/4k", "1k", true]],
      gpt_image_2: [["resolution", "Level", "1k/2k/4k", "2k", true], ["quality", "Quality", "low/medium/high", "high", false]],
      gpt_image_2_6: [["resolution", "Level", "1k/2k/4k", "1k", true], ["quality", "Quality", "low/medium/high/xhigh/max", "low", false]],
      text2image_soul_v2: [["quality", "Level", "1.5k/2k", "2k", true]],
    });
    for (const m of kie.KIE_TABLE.models) expect(m.settings, m.id).toEqual([]);
    // The public resolution/quality fields are the same declarations (one source).
    for (const t of tables)
      for (const m of t.models) {
        const s = (id: string) => m.settings.find((x) => x.id === id);
        expect(m.resolution && { values: m.resolution.values, default: m.resolution.default }, m.id).toEqual(s("resolution") ? { values: s("resolution")!.values, default: s("resolution")!.default } : null);
        expect(m.quality?.values ?? null, m.id).toEqual(s("quality")?.values ?? null);
      }
  });

  it("aspects, modes and pinned flags per Higgsfield model", () => {
    const NB = "1:1 3:2 2:3 4:3 3:4 4:5 5:4 9:16 16:9 21:9";
    const GPT = "1:1 4:3 3:4 16:9 21:9 9:16 3:2 2:3 4:5 5:4";
    expect(Object.fromEntries(HIGGSFIELD_TABLE.models.map((m) => [m.id, [m.modes.join("/"), m.aspects.join(" "), m.fixed, m.maxSources]]))).toEqual({
      nano_banana_2: ["generate/remix", NB, {}, 4],
      nano_banana_2_lite: ["generate/remix", NB, { thinking: "HIGH" }, 4],
      nano_banana_3: ["generate", NB, { batch_size: "1", output_format: "png", thinking_level: "medium" }, 0],
      gpt_image_2: ["generate/remix", GPT, {}, 4],
      gpt_image_2_6: ["generate", GPT, { batch_size: "1", output_format: "png" }, 0],
      text2image_soul_v2: ["generate/remix", "1:1 16:9 9:16 4:3 3:4 3:2 2:3", {}, 1],
    });
    expect(kie.KIE_TABLE.models.map((m) => m.fixed)).toEqual([{ output_format: "png" }, { output_format: "png" }]);
  });

  // W2-1b changed this test: publicOptions now also sends each model's settings, slots and limits (the make bar reads
  // them). Every base field is still byte for byte what the base code sent; aspects and pinned flags never leave.
  it("publicOptions keeps every base field byte for byte and adds exactly settings, slots and limits from the entry", () => {
    const strip = (o: ReturnType<typeof publicOptions>) => ({ ...o, models: o.models.map(({ settings: _s, slots: _l, limits: _m, ...rest }) => rest) });
    const cases = [
      [HIGGSFIELD_TABLE, true, BASE_PUBLIC.higgsfield],
      [MOCK_TABLE, true, BASE_PUBLIC.mock],
      [kie.KIE_TABLE, false, BASE_PUBLIC.kie],
    ] as const;
    for (const [table, paid, base] of cases) {
      const out = publicOptions(table, paid);
      expect(JSON.stringify(strip(out))).toBe(base);
      out.models.forEach((m, i) => {
        const entry = table.models[i]!;
        expect({ settings: m.settings, slots: m.slots, limits: m.limits }, m.id).toEqual({ settings: entry.settings, slots: entry.slots, limits: entry.limits });
        expect(Object.keys(m), m.id).not.toContain("aspects");
        expect(Object.keys(m), m.id).not.toContain("fixed");
      });
      // The client schema reads it back whole (no field dropped by the parse).
      expect(GenOptionsSchema.parse(JSON.parse(JSON.stringify(out)))).toEqual(JSON.parse(JSON.stringify(out)));
    }
  });
});

// ---- 2. the request check

/**
 * Every refusal the request check has today, with the line that makes it (apps/web/src/agent-server/providers/options.ts
 * on the base code): unknown model (:94), a mode the model lacks (:95), a level or quality on a model without one (:98),
 * a value not in the list (:102), too many sources (:107-108, two wordings). Aspect and frame never refuse: the
 * nearest aspect is chosen (:114) and a frame raises a default level (:120-124).
 */
describe("2. the request check refuses before any provider call", () => {
  const refused: [string, Record<string, unknown>, RegExp][] = [
    ["an unknown model", { model: "seedance_2_0" }, /^seedance_2_0 is not an image model higgsfield offers here$/],
    ["a mode the model lacks", { mode: "remix", model: "gpt_image_2_6", sources: [{ itemId: "u_x" }] }, /^GPT Image 2\.6 cannot remix$/],
    ["a level on a model without one", { model: "text2image_soul_v2", resolution: "2k" }, /^Higgsfield Soul 2\.0 has no level to choose$/],
    ["a quality on a model without one", { model: "nano_banana_3", quality: "high" }, /^Nano Banana 3 has no quality to choose$/],
    ["a level the model lacks", { model: "nano_banana_2_lite", resolution: "2k" }, /^Nano Banana 2 Lite has no resolution 2k$/],
    ["a quality the model lacks", { model: "gpt_image_2", quality: "xhigh" }, /^GPT Image 2 has no quality xhigh$/],
    ["too many sources", { mode: "remix", model: "text2image_soul_v2", sources: [{ itemId: "u_a" }, { itemId: "u_b" }] }, /^Higgsfield Soul 2\.0 takes at most 1 source image$/],
    ["sources on a model that takes none", { model: "nano_banana_3", sources: [{ itemId: "u_a" }] }, /^Nano Banana 3 takes no source images$/],
  ];

  it.each(refused)("higgsfield: refuses %s with 422 in our words, estimate and run, and execFile is never called", async (_n, body, message) => {
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const req = { mode: "generate", prompt: PROMPT, ...body };
    const e = await estimateRoute.POST(post("/api/generate/estimate", req));
    expect(e.status).toBe(422);
    expect(((await e.json()) as { error: string }).error).toMatch(message);
    const r = await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })));
    expect(r.status).toBe(422);
    expect(execCalls).toEqual([]);
  });

  /**
   * Refusals that happen before the request check, in the request schema (packages/schema/src/generation.ts on the
   * base code): prompt 1..GEN_PROMPT_MAX (:79), at most GEN_MAX_SOURCES sources (:81), a level or quality longer than
   * GEN_OPTION_MAX (:89-90), width and height GEN_SIDE_MIN..GEN_SIDE_MAX (:75, :91-92), remix needs a source (:99-100).
   */
  const schemaRefused: [string, Record<string, unknown>][] = [
    ["an empty prompt", { prompt: "  " }],
    ["a prompt over GEN_PROMPT_MAX", { prompt: "x".repeat(GEN_PROMPT_MAX + 1) }],
    ["more than GEN_MAX_SOURCES sources", { sources: Array.from({ length: GEN_MAX_SOURCES + 1 }, (_, i) => ({ itemId: `u_${i}` })) }],
    ["remix with no source", { mode: "remix", sources: [] }],
    ["a level longer than GEN_OPTION_MAX", { resolution: "x".repeat(21) }],
    ["a width under GEN_SIDE_MIN", { width: GEN_SIDE_MIN - 1, height: 512 }],
    ["a height over GEN_SIDE_MAX", { width: 512, height: GEN_SIDE_MAX + 1 }],
  ];
  it.each(schemaRefused)("higgsfield: the request schema refuses %s with 400, estimate and run, and execFile is never called", async (_n, body) => {
    process.env.STASH_GEN_PROVIDER = "higgsfield";
    const req = { mode: "generate", prompt: PROMPT, ...body };
    expect((await estimateRoute.POST(post("/api/generate/estimate", req))).status).toBe(400);
    expect((await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })))).status).toBe(400);
    expect(execCalls).toEqual([]);
  });

  it("kie: references in generate are refused (jobs.ts checkReferences) and fetch is never called", async () => {
    process.env.STASH_GEN_PROVIDER = "kie";
    const fetchSpy = vi.fn(async () => { throw new Error("no network in tests"); });
    vi.stubGlobal("fetch", fetchSpy);
    const req = { mode: "generate", prompt: PROMPT, sources: [{ itemId: "u_x" }] };
    const e = await estimateRoute.POST(post("/api/generate/estimate", req));
    expect(((await e.json()) as { code: string }).code).toBe("references_unsupported");
    const r = await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })));
    expect(((await r.json()) as { code: string }).code).toBe("references_unsupported");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("kie: an only source over KIE_SOURCE_MAX_BYTES is refused before its upload (kie.ts upload)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w2-kie-big-"));
    const big = join(dir, "big.png");
    writeFileSync(big, "");
    truncateSync(big, kie.KIE_SOURCE_MAX_BYTES + 1);
    const fetchSpy = vi.fn(async () => { throw new Error("no network in tests"); });
    vi.stubGlobal("fetch", fetchSpy);
    process.env.KIE_API_KEY = "test-key-not-real";
    try {
      const choice = { model: "google/nano-banana-edit", resolution: null, quality: null, aspect: "16:9", sourceCount: 1 };
      await expect(kie.kieProvider.run({ mode: "remix", prompt: PROMPT, choice, sourceFiles: [big], signal: sig() })).rejects.toMatchObject({
        code: "provider_rejected",
        message: "source image is too large for Kie",
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      delete process.env.KIE_API_KEY;
    }
  });

  const mockRefused: [string, Record<string, unknown>][] = [
    ["an unknown model", { model: "nano_banana_2" }],
    ["a level the model lacks", { model: "mock-image-lite", resolution: "2k" }],
    ["a quality on a model without one", { quality: "high" }],
    ["too many sources", { mode: "remix", model: "mock-image-lite", sources: [{ itemId: "u_a" }, { itemId: "u_b" }] }],
  ];
  it.each(mockRefused)("mock: refuses %s and never calls the provider's estimate or run", async (_n, body) => {
    const est = vi.spyOn(mockProvider, "estimate");
    const run = vi.spyOn(mockProvider, "run");
    const submit = vi.spyOn(mockProvider, "submit");
    const follow = vi.spyOn(mockProvider, "follow");
    const req = { mode: "generate", prompt: PROMPT, ...body };
    expect((await estimateRoute.POST(post("/api/generate/estimate", req))).status).toBe(422);
    expect((await generateRoute.POST(post("/api/generate", await withApproval({ ...req, maxCredits: 100 })))).status).toBe(422);
    expect(est).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(follow).not.toHaveBeenCalled();
  });

  it("an aspect the model lacks is not refused: the nearest one is chosen (Soul has no 21:9)", () => {
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "text2image_soul_v2", width: 2100, height: 900, sourceCount: 0 }).aspect).toBe("16:9");
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_2", width: 2100, height: 900, sourceCount: 0 }).aspect).toBe("21:9");
  });

  it("a frame sets the aspect and raises a default level too small for it; a named level is kept (W1-B1)", () => {
    const frame = { width: 1920, height: 1080 };
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_3", frame, sourceCount: 0 })).toEqual({ model: "nano_banana_3", resolution: "2k", quality: null, aspect: "16:9", sourceCount: 0 });
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nano_banana_3", resolution: "1k", frame, sourceCount: 0 }).resolution).toBe("1k");
    expect(normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "text2image_soul_v2", frame: { width: 3000, height: 3000 }, sourceCount: 0 })).toMatchObject({ quality: "2k", aspect: "1:1" });
  });

  it("refusals are ChoiceErrors from normalizeChoice itself (the one place a request becomes a choice)", () => {
    expect(() => normalizeChoice(HIGGSFIELD_TABLE, "generate", { model: "nope", sourceCount: 0 })).toThrow(ChoiceError);
  });
});

// ---- 3. argument pins

/** The model arguments shared by cost and create, per "mode|model|level|quality|aspect", captured on the base code. */
const PINS: Record<string, string[]> = {
  "generate|nano_banana_2|1k||1:1": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k"],
  "generate|nano_banana_2|1k||3:2": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k"],
  "generate|nano_banana_2|1k||2:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k"],
  "generate|nano_banana_2|1k||4:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k"],
  "generate|nano_banana_2|1k||3:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k"],
  "generate|nano_banana_2|1k||4:5": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k"],
  "generate|nano_banana_2|1k||5:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k"],
  "generate|nano_banana_2|1k||9:16": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k"],
  "generate|nano_banana_2|1k||16:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k"],
  "generate|nano_banana_2|1k||21:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k"],
  "generate|nano_banana_2|2k||1:1": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k"],
  "generate|nano_banana_2|2k||3:2": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k"],
  "generate|nano_banana_2|2k||2:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k"],
  "generate|nano_banana_2|2k||4:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k"],
  "generate|nano_banana_2|2k||3:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k"],
  "generate|nano_banana_2|2k||4:5": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k"],
  "generate|nano_banana_2|2k||5:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k"],
  "generate|nano_banana_2|2k||9:16": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k"],
  "generate|nano_banana_2|2k||16:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k"],
  "generate|nano_banana_2|2k||21:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k"],
  "generate|nano_banana_2|4k||1:1": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k"],
  "generate|nano_banana_2|4k||3:2": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k"],
  "generate|nano_banana_2|4k||2:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k"],
  "generate|nano_banana_2|4k||4:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k"],
  "generate|nano_banana_2|4k||3:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k"],
  "generate|nano_banana_2|4k||4:5": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k"],
  "generate|nano_banana_2|4k||5:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k"],
  "generate|nano_banana_2|4k||9:16": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k"],
  "generate|nano_banana_2|4k||16:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k"],
  "generate|nano_banana_2|4k||21:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k"],
  "remix|nano_banana_2|1k||1:1": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k"],
  "remix|nano_banana_2|1k||3:2": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k"],
  "remix|nano_banana_2|1k||2:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k"],
  "remix|nano_banana_2|1k||4:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k"],
  "remix|nano_banana_2|1k||3:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k"],
  "remix|nano_banana_2|1k||4:5": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k"],
  "remix|nano_banana_2|1k||5:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k"],
  "remix|nano_banana_2|1k||9:16": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k"],
  "remix|nano_banana_2|1k||16:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k"],
  "remix|nano_banana_2|1k||21:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k"],
  "remix|nano_banana_2|2k||1:1": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k"],
  "remix|nano_banana_2|2k||3:2": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k"],
  "remix|nano_banana_2|2k||2:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k"],
  "remix|nano_banana_2|2k||4:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k"],
  "remix|nano_banana_2|2k||3:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k"],
  "remix|nano_banana_2|2k||4:5": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k"],
  "remix|nano_banana_2|2k||5:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k"],
  "remix|nano_banana_2|2k||9:16": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k"],
  "remix|nano_banana_2|2k||16:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k"],
  "remix|nano_banana_2|2k||21:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k"],
  "remix|nano_banana_2|4k||1:1": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k"],
  "remix|nano_banana_2|4k||3:2": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k"],
  "remix|nano_banana_2|4k||2:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k"],
  "remix|nano_banana_2|4k||4:3": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k"],
  "remix|nano_banana_2|4k||3:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k"],
  "remix|nano_banana_2|4k||4:5": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k"],
  "remix|nano_banana_2|4k||5:4": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k"],
  "remix|nano_banana_2|4k||9:16": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k"],
  "remix|nano_banana_2|4k||16:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k"],
  "remix|nano_banana_2|4k||21:9": ["nano_banana_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k"],
  "generate|nano_banana_2_lite|1k||1:1": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||3:2": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||2:3": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||4:3": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||3:4": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||4:5": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||5:4": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||9:16": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||16:9": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_2_lite|1k||21:9": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||1:1": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||3:2": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||2:3": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||4:3": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||3:4": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||4:5": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||5:4": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||9:16": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||16:9": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--thinking=HIGH"],
  "remix|nano_banana_2_lite|1k||21:9": ["nano_banana_2_lite", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--thinking=HIGH"],
  "generate|nano_banana_3|1k||1:1": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||3:2": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||2:3": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||4:3": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||3:4": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||4:5": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||5:4": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||9:16": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||16:9": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|1k||21:9": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||1:1": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||3:2": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||2:3": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||4:3": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||3:4": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||4:5": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||5:4": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||9:16": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||16:9": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|2k||21:9": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||1:1": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||3:2": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||2:3": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||4:3": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||3:4": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||4:5": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||5:4": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||9:16": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||16:9": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|nano_banana_3|4k||21:9": ["nano_banana_3", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--batch_size=1", "--output_format=png", "--thinking_level=medium"],
  "generate|gpt_image_2|1k|low|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|low|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=low"],
  "generate|gpt_image_2|1k|medium|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|medium|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=medium"],
  "generate|gpt_image_2|1k|high|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|1k|high|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=high"],
  "generate|gpt_image_2|2k|low|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|low|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=low"],
  "generate|gpt_image_2|2k|medium|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|medium|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=medium"],
  "generate|gpt_image_2|2k|high|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|2k|high|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=high"],
  "generate|gpt_image_2|4k|low|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|low|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=low"],
  "generate|gpt_image_2|4k|medium|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|medium|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=medium"],
  "generate|gpt_image_2|4k|high|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2|4k|high|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|1k|low|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|low|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=low"],
  "remix|gpt_image_2|1k|medium|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|medium|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=medium"],
  "remix|gpt_image_2|1k|high|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|1k|high|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=high"],
  "remix|gpt_image_2|2k|low|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|low|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=low"],
  "remix|gpt_image_2|2k|medium|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|medium|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=medium"],
  "remix|gpt_image_2|2k|high|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|2k|high|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=high"],
  "remix|gpt_image_2|4k|low|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|low|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=low"],
  "remix|gpt_image_2|4k|medium|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|medium|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=medium"],
  "remix|gpt_image_2|4k|high|1:1": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|4:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|3:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|16:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|21:9": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|9:16": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|3:2": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|2:3": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|4:5": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=high"],
  "remix|gpt_image_2|4k|high|5:4": ["gpt_image_2", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=high"],
  "generate|gpt_image_2_6|1k|low|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|low|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|medium|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|high|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|xhigh|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|1k|max|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=1k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|low|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|medium|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|high|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|xhigh|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|2k|max|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=2k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|low|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=low", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|medium|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=medium", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|high|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=high", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|xhigh|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=xhigh", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|1:1": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|4:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|3:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|16:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|21:9": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=21:9", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|9:16": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|3:2": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|2:3": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|4:5": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=4:5", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|gpt_image_2_6|4k|max|5:4": ["gpt_image_2_6", "--prompt=a red chair on grass", "--aspect_ratio=5:4", "--resolution=4k", "--quality=max", "--batch_size=1", "--output_format=png"],
  "generate|text2image_soul_v2||1.5k|1:1": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--quality=1.5k"],
  "generate|text2image_soul_v2||1.5k|16:9": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--quality=1.5k"],
  "generate|text2image_soul_v2||1.5k|9:16": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--quality=1.5k"],
  "generate|text2image_soul_v2||1.5k|4:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--quality=1.5k"],
  "generate|text2image_soul_v2||1.5k|3:4": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--quality=1.5k"],
  "generate|text2image_soul_v2||1.5k|3:2": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--quality=1.5k"],
  "generate|text2image_soul_v2||1.5k|2:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--quality=1.5k"],
  "generate|text2image_soul_v2||2k|1:1": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--quality=2k"],
  "generate|text2image_soul_v2||2k|16:9": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--quality=2k"],
  "generate|text2image_soul_v2||2k|9:16": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--quality=2k"],
  "generate|text2image_soul_v2||2k|4:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--quality=2k"],
  "generate|text2image_soul_v2||2k|3:4": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--quality=2k"],
  "generate|text2image_soul_v2||2k|3:2": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--quality=2k"],
  "generate|text2image_soul_v2||2k|2:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--quality=2k"],
  "remix|text2image_soul_v2||1.5k|1:1": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--quality=1.5k"],
  "remix|text2image_soul_v2||1.5k|16:9": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--quality=1.5k"],
  "remix|text2image_soul_v2||1.5k|9:16": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--quality=1.5k"],
  "remix|text2image_soul_v2||1.5k|4:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--quality=1.5k"],
  "remix|text2image_soul_v2||1.5k|3:4": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--quality=1.5k"],
  "remix|text2image_soul_v2||1.5k|3:2": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--quality=1.5k"],
  "remix|text2image_soul_v2||1.5k|2:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--quality=1.5k"],
  "remix|text2image_soul_v2||2k|1:1": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=1:1", "--quality=2k"],
  "remix|text2image_soul_v2||2k|16:9": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=16:9", "--quality=2k"],
  "remix|text2image_soul_v2||2k|9:16": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=9:16", "--quality=2k"],
  "remix|text2image_soul_v2||2k|4:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=4:3", "--quality=2k"],
  "remix|text2image_soul_v2||2k|3:4": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:4", "--quality=2k"],
  "remix|text2image_soul_v2||2k|3:2": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=3:2", "--quality=2k"],
  "remix|text2image_soul_v2||2k|2:3": ["text2image_soul_v2", "--prompt=a red chair on grass", "--aspect_ratio=2:3", "--quality=2k"],
};

/** Kie createTask body per "mode|model|aspect", captured on the base code (remix uploads one source). */
const KIE_PINS: Record<string, unknown> = {
  "generate|google/nano-banana|1:1": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "1:1", "output_format": "png"}},
  "generate|google/nano-banana|9:16": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "9:16", "output_format": "png"}},
  "generate|google/nano-banana|16:9": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "16:9", "output_format": "png"}},
  "generate|google/nano-banana|3:4": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "3:4", "output_format": "png"}},
  "generate|google/nano-banana|4:3": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "4:3", "output_format": "png"}},
  "generate|google/nano-banana|3:2": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "3:2", "output_format": "png"}},
  "generate|google/nano-banana|2:3": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "2:3", "output_format": "png"}},
  "generate|google/nano-banana|5:4": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "5:4", "output_format": "png"}},
  "generate|google/nano-banana|4:5": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "4:5", "output_format": "png"}},
  "generate|google/nano-banana|21:9": {"model": "google/nano-banana", "input": {"prompt": "a red chair on grass", "aspect_ratio": "21:9", "output_format": "png"}},
  "remix|google/nano-banana-edit|1:1": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "1:1", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|9:16": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "9:16", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|16:9": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "16:9", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|3:4": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "3:4", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|4:3": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "4:3", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|3:2": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "3:2", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|2:3": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "2:3", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|5:4": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "5:4", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|4:5": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "4:5", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
  "remix|google/nano-banana-edit|21:9": {"model": "google/nano-banana-edit", "input": {"prompt": "a red chair on grass", "aspect_ratio": "21:9", "output_format": "png", "image_urls": ["https://tempfile.redpandaai.co/x.png"]}},
};

/** Every case the catalog offers (the same walk the base capture made). */
function cases() {
  const out: { key: string; mode: "generate" | "remix"; choice: import("@/agent-server/providers/options").GenChoice }[] = [];
  for (const m of HIGGSFIELD_TABLE.models)
    for (const mode of m.modes)
      for (const resolution of m.resolution?.values ?? [null])
        for (const quality of m.quality?.values ?? [null])
          for (const aspect of m.aspects)
            out.push({ key: [mode, m.id, resolution, quality, aspect].join("|"), mode, choice: { model: m.id, resolution, quality, aspect, sourceCount: mode === "remix" ? Math.min(2, m.maxSources) : 0 } });
  return out;
}

describe("3. one builder makes the exact provider arguments; pinned for every case", () => {
  it("the pinned cases and the catalog's cases are the same set (468), both ways", () => {
    const keys = cases().map((c) => c.key);
    expect(keys.length).toBe(468);
    expect(new Set(keys).size).toBe(468);
    expect([...keys].sort()).toEqual(Object.keys(PINS).sort());
  });

  it("higgsfieldCommand builds the exact cost and create argv for every model, mode, level, quality and aspect", () => {
    for (const { key, choice } of cases()) {
      const shared = PINS[key]!;
      const imgs = files(choice.sourceCount).map((f) => `--image=${f}`);
      expect(higgsfield.higgsfieldCommand("cost", PROMPT, choice, files(choice.sourceCount)), key).toEqual(["generate", "cost", ...shared, "--json"]);
      expect(higgsfield.higgsfieldCommand("create", PROMPT, choice, files(choice.sourceCount)), key).toEqual(["generate", "create", ...shared, ...imgs, "--wait", "--wait-timeout", "5m", "--json"]);
    }
  });

  it("the provider sends exactly the builder's argv to execFile (estimate and run)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in tests"); }));
    let n = 0;
    for (const { key, mode, choice } of cases()) {
      execCalls.length = 0;
      await higgsfield.higgsfieldProvider.estimate({ mode, prompt: PROMPT, choice });
      await higgsfield.higgsfieldProvider.run({ mode, prompt: PROMPT, choice, sourceFiles: files(choice.sourceCount), signal: sig() }).catch(() => undefined);
      expect(execCalls, key).toEqual([higgsfield.higgsfieldCommand("cost", PROMPT, choice, files(choice.sourceCount)), higgsfield.higgsfieldCommand("create", PROMPT, choice, files(choice.sourceCount))]);
      n++;
    }
    expect(n).toBe(468);
  });

  it("a cost call never carries --image, whatever the source count", () => {
    const choice = { model: "nano_banana_2", resolution: "2k", quality: null, aspect: "1:1", sourceCount: 4 };
    expect(higgsfield.higgsfieldCommand("cost", PROMPT, choice, files(4)).some((a) => a.startsWith("--image"))).toBe(false);
    expect(higgsfield.higgsfieldCommand("create", PROMPT, choice, files(4)).filter((a) => a.startsWith("--image="))).toHaveLength(4);
  });

  it("an alias or an unknown id is refused before any argument is built (provider_rejected, before submit)", () => {
    for (const model of ["nano_banana_pro", "seedance_2_0"]) {
      let err: unknown = null;
      try {
        higgsfield.higgsfieldCommand("cost", PROMPT, { model, resolution: "2k", quality: null, aspect: "1:1", sourceCount: 0 }, []);
      } catch (e) {
        err = e;
      }
      expect(err, model).toMatchObject({ code: "provider_rejected", beforeSubmit: true });
    }
  });

  it("kieInput builds the exact createTask input for every Kie mode and aspect", () => {
    const keys: string[] = [];
    for (const m of kie.KIE_TABLE.models)
      for (const mode of m.modes)
        for (const aspect of m.aspects) {
          const key = [mode, m.id, aspect].join("|");
          keys.push(key);
          const choice = { model: m.id, resolution: null, quality: null, aspect, sourceCount: mode === "remix" ? 1 : 0 };
          const body = { model: m.id, input: kie.kieInput(PROMPT, choice, mode === "remix" ? ["https://tempfile.redpandaai.co/x.png"] : null) };
          // Same keys in the same order (the JSON sent is the same text).
          expect(JSON.stringify(body), key).toBe(JSON.stringify(KIE_PINS[key]));
        }
    expect(keys.sort()).toEqual(Object.keys(KIE_PINS).sort());
  });

  it("the Kie provider sends exactly kieInput in its createTask body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w2-kie-"));
    const src = join(dir, "s.png");
    writeFileSync(src, "png");
    process.env.KIE_API_KEY = "test-key-not-real";
    try {
      for (const m of kie.KIE_TABLE.models)
        for (const mode of m.modes) {
          let body: unknown = null;
          vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
            const u = String(url);
            if (u.includes("file-stream-upload")) return Response.json({ code: 200, data: { downloadUrl: "https://tempfile.redpandaai.co/x.png" } });
            if (u.includes("createTask")) {
              body = JSON.parse(String(init!.body));
              return Response.json({ code: 200, data: { taskId: "t1" } });
            }
            if (u.includes("recordInfo")) return Response.json({ code: 200, data: { state: "fail" } });
            throw new Error(`unexpected fetch ${u}`);
          }));
          const choice = { model: m.id, resolution: null, quality: null, aspect: "16:9", sourceCount: mode === "remix" ? 1 : 0 };
          await kie.kieProvider.run({ mode, prompt: PROMPT, choice, sourceFiles: mode === "remix" ? [src] : [], signal: sig() }).catch(() => undefined);
          expect(body).toEqual(KIE_PINS[[mode, m.id, "16:9"].join("|")]);
        }
    } finally {
      delete process.env.KIE_API_KEY;
    }
  });
});

// ---- 4. the estimate result names where shape comes from (real-run side-bar finding, memory/findings.md 2026-12-11)

describe("4. estimate_generation result: shape comes from the frame and the aspect setting", () => {
  it("tells the model not to name an aspect ratio, a widescreen or letterbox format or a frame border in the prompt", async () => {
    const ctx = {
      config: { agentName: "chat", scope: { type: "library" }, context: { surface: "library" }, allowGeneration: false, maxGenerations: 4 },
      api: async () => Response.json({ estimate: { provider: "mock", model: "m", credits: 1, spentToday: 0, dailyCap: 20, allowed: true, reason: null, sendsMedia: [] } }),
      canvas: null,
      budget: { generations: 0, removals: 0 },
    };
    const text = (await TOOL_HANDLERS.estimate_generation(ctx as never, { mode: "generate", prompt: "16:9 film still" } as never)) as string;
    const out = JSON.parse(text.slice(text.indexOf("\n") + 1)) as { estimate: unknown; note: string };
    expect(out.estimate).toMatchObject({ credits: 1 });
    expect(out.note).toMatch(/frame and the aspect setting/);
    expect(out.note).toMatch(/aspect ratio/);
    expect(out.note).toMatch(/widescreen/);
    expect(out.note).toMatch(/letterbox/);
    expect(out.note).toMatch(/border/);
  });
});

it("S3: malformed mock receipts are typed provider errors", async () => {
  const input={mode:"generate" as const,prompt:PROMPT,choice:{model:"mock-image-1",resolution:null,quality:null,aspect:"1:1",sourceCount:0},signal:sig()};
  for(const id of ["mock:x:::","mock:x:1:1:bad","mock:x:1:1:ok:extra"])
    await expect(mockProvider.follow(id,input)).rejects.toMatchObject({code:"provider_error",message:"invalid mock receipt"});
});

it("S4: a Kie follower with a stored receipt only reads recordInfo, never uploads or creates", async () => {
  const old=process.env.KIE_API_KEY;
  process.env.KIE_API_KEY="test-key-not-real";
  const calls:{url:string;method:string}[]=[];
  const fetchStub=vi.fn(async(url: string|URL,init?:RequestInit)=>{
    calls.push({url:String(url),method:init?.method??"GET"});
    if(String(url).includes("/jobs/recordInfo?taskId=saved_task"))
      return Response.json({code:200,data:{state:"fail"}});
    throw new Error("unexpected fetch");
  });
  vi.stubGlobal("fetch",fetchStub);
  try {
    const choice={model:kie.KIE_TABLE.defaults.generate,resolution:null,quality:null,aspect:"1:1",sourceCount:0};
    await expect(kie.kieProvider.follow("saved_task",{mode:"generate",prompt:PROMPT,choice,signal:sig()})).rejects.toMatchObject({code:"provider_rejected"});
    expect(calls).toEqual([{url:`${kie.KIE_BASE}/jobs/recordInfo?taskId=saved_task`,method:"GET"}]);
  } finally {
    if(old===undefined)delete process.env.KIE_API_KEY;else process.env.KIE_API_KEY=old;
  }
});
