// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * view_items on the server (local media only, downscaled, capped) and the model availability check behind
 * GET /api/agent/models. A fake downscaler keeps most cases off `sips`; one darwin-only case runs the real one.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AgentModelsResponseSchema } from "@stash/schema";
import { BASE, post, tempStore } from "./helpers";

const dir = tempStore("view");
const { buildUserItem, dataHome, getStore } = await import("@stash/data");
const { agentServerConfig } = await import("@/agent-server/config");
const { agentModels, runnerAvailability } = await import("@/agent-server/models");
const { downscale, VIEW_MAX_BYTES, VIEW_MAX_CALLS, VIEW_MAX_SIDE, viewItems } = await import("@/agent-server/view");
const { inspectImage } = await import("@/agent-server/providers/types");
const viewRoute = await import("@/app/api/agent/view/route");
const modelsRoute = await import("@/app/api/agent/models/route");
type LiveRun = import("@/agent-server/state").LiveRun;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

function picks() {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const items: { id: string; kind: string; file?: string | null }[] = Array.isArray(raw) ? raw : raw.items;
  const local = items.filter((i) => i.kind === "image" && /\.(jpe?g|png)$/i.test(i.file ?? "")).map((i) => i.id);
  if (local.length < 2) throw new Error("the data home needs two local image items");
  return { a: local[0]!, b: local[1]! };
}

/** A minimal JPEG (SOF0 header only) that inspectImage reads as 800 x 600, padded to `size` bytes. */
function jpeg(size = 64): Uint8Array {
  const head = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20];
  const b = new Uint8Array(Math.max(size, head.length + 2));
  b.set(head);
  b.set([0xff, 0xd9], b.length - 2);
  return b;
}

const run = () => ({ views: 0 }) as unknown as LiveRun;

describe("view_items (server)", () => {
  const { a, b } = picks();

  it("downscales local media, skips remote media and unknown items, and never fetches a URL", async () => {
    const scope = fixtureScope();
    const remoteOnly = getStore(scope).putItem(
      buildUserItem({
        kind: "image",
        title: "Remote Only",
        payload: { media: { root: "remote", url: "https://cdn.example.test/remote.png" }, width: 800, height: 600 },
      }),
    );
    const files: string[] = [];
    const out = await viewItems(scope, run(), [{ itemId: a }, { itemId: remoteOnly.id }, { itemId: "no-such-item" }], async (file) => {
      files.push(file);
      return jpeg();
    });
    expect(out.images).toEqual([{ itemId: a, part: null, title: expect.any(String), width: 800, height: 600, mimeType: "image/jpeg", data: expect.any(String) }]);
    expect(out.skipped).toEqual([
      { itemId: remoteOnly.id, part: null, reason: expect.stringContaining("remote") },
      { itemId: "no-such-item", part: null, reason: "item not found" },
    ]);
    expect(files).toHaveLength(1);
    expect(files[0]!.startsWith("/")).toBe(true);
  });

  it("keeps one call under the byte cap and one run under the call cap", async () => {
    const big = jpeg(VIEW_MAX_BYTES - 100);
    const out = await viewItems(fixtureScope(), run(), [{ itemId: a }, { itemId: b }], async () => big);
    expect(out.images).toHaveLength(1);
    expect(out.skipped[0]!.reason).toMatch(/byte cap/);

    const r = run();
    for (let i = 0; i < VIEW_MAX_CALLS; i++) await viewItems(fixtureScope(), r, [{ itemId: a }], async () => jpeg());
    await expect(viewItems(fixtureScope(), r, [{ itemId: a }], async () => jpeg())).rejects.toMatchObject({ status: 429 });
  });

  it("refuses a run without view_items and skips a result that is not a JPEG inside the side cap (audit 2026-12-09)", async () => {
    const noVision = { views: 0, tools: new Set(["search_library"]) } as unknown as LiveRun;
    await expect(viewItems(fixtureScope(), noVision, [{ itemId: a }], async () => jpeg())).rejects.toMatchObject({ status: 403 });
    const tooWide = jpeg();
    tooWide.set([0x08, 0x02, 0x58, 0x08, 0x00], 6); // 2048 px wide
    const out = await viewItems(fixtureScope(), run(), [{ itemId: a }], async () => tooWide);
    expect(out.images).toHaveLength(0);
    expect(out.skipped[0]!.reason).toMatch(/not valid/);
  });

  it.runIf(process.platform === "darwin")("shrinks a real library image to a JPEG of at most 1024 px with sips", async () => {
    const out = await viewItems(fixtureScope(), run(), [{ itemId: a }], downscale);
    if (!out.images.length) throw new Error(`not viewed: ${JSON.stringify(out.skipped)}`);
    const img = inspectImage(Buffer.from(out.images[0]!.data, "base64"))!;
    expect(img.mime).toBe("image/jpeg");
    expect(Math.max(img.width, img.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);
  });

  it("the route answers only a live run", async () => {
    const res = await viewRoute.POST(post("/api/agent/view", { items: [{ itemId: a }] }, { "x-stash-agent-run": "r_" + "0".repeat(32) }));
    expect(res.status).toBe(403);
    const none = await viewRoute.POST(post("/api/agent/view", { items: [{ itemId: a }] }));
    expect(none.status).toBe(403);
  });
});

describe("model availability", () => {
  const home = mkdtempSync(join(dir, "home-"));
  const cfg = (s: Record<string, string>) => agentServerConfig({ ...s });

  it("needs the CLI, and for Codex its login file", () => {
    expect(runnerAvailability("claude-cli", cfg({ STASH_CLAUDE_BIN: process.execPath }), home)).toEqual({ available: true, reason: null });
    expect(runnerAvailability("claude-cli", cfg({ STASH_CLAUDE_BIN: "/nonexistent/claude" }), home).available).toBe(false);
    const codex = cfg({ STASH_CODEX_BIN: process.execPath });
    expect(runnerAvailability("codex-cli", codex, home)).toEqual({ available: false, reason: expect.stringContaining("signed in") });
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex", "auth.json"), "{}");
    expect(runnerAvailability("codex-cli", codex, home).available).toBe(true);
    expect(runnerAvailability("agy-cli", cfg({ STASH_AGY_BIN: "/nonexistent/agy" }), home).available).toBe(false);
  });

  it("GET /api/agent/models lists the registry with availability (the test env has no Codex or agy CLI)", async () => {
    const body = AgentModelsResponseSchema.parse(await (await modelsRoute.GET(new Request(`${BASE}/api/agent/models`))).json());
    expect(body.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.3-astra", "gemini-4-neon-high"]);
    expect(body.models.find((m) => m.id === "gpt-6.3-astra")).toMatchObject({ available: false, reason: expect.any(String) });
    expect(body.models.filter((m) => m.default).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    expect(agentModels()).toHaveLength(4);
  });
});

describe("vision grants", () => {
  it("grants canvas vision to each registered model and keeps the text-only fallback", async () => {
    const { allowedTools, systemRules } = await import("@/agent-server/runner");
    const { AGENT_MODEL_REGISTRY } = await import("@stash/schema");
    const req: import("@stash/schema").ChatRequest = { scope: { type: "canvas", canvasId: "c1" }, message: "hi", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } };
    for (const entry of AGENT_MODEL_REGISTRY) {
      expect(allowedTools(req, entry.vision).has("view_items")).toBe(true);
      expect(allowedTools(req, entry.vision).has("view_frame")).toBe(true);
    }
    expect(allowedTools(req, true).has("view_items")).toBe(true);
    expect(allowedTools(req, false).has("view_items")).toBe(false);
    expect(allowedTools(req, false).has("get_item")).toBe(true);
    expect(systemRules(req, false, false)).toContain("cannot see images");
    expect(systemRules(req, false, false)).not.toContain("call view_items");
    expect(systemRules(req, false, true)).toContain("call view_items");
  });
});
