// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT_MODEL_REGISTRY, AgentModelsResponseSchema, type ChatRequest } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { BASE, post, tempStore } from "./helpers";

const dir = tempStore("view");
const { buildUserItem, dataHome, getStore } = await import("@stash/data");
const { agentServerConfig } = await import("@/agent-server/config");
const { agentModels, runnerAvailability } = await import("@/agent-server/models");
const { downscale, VIEW_MAX_BYTES, VIEW_MAX_CALLS, VIEW_MAX_SIDE, viewItems } = await import("@/agent-server/view");
const { inspectImage } = await import("@/agent-server/providers/types");
const { allowedTools, systemRules } = await import("@/agent-server/runner");
const viewRoute = await import("@/app/api/agent/view/route");
const modelsRoute = await import("@/app/api/agent/models/route");
type LiveRun = import("@/agent-server/state").LiveRun;

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const picks = () => {
  const raw = JSON.parse(readFileSync(join(dataHome(), "library.json"), "utf8"));
  const local = ((Array.isArray(raw) ? raw : raw.items) as { id: string; kind: string; file?: string | null }[])
    .filter((i) => i.kind === "image" && /\.(jpe?g|png)$/i.test(i.file ?? "")).map((i) => i.id);
  return { a: local[0]!, b: local[1]! };
};
const jpeg = (size = 64) => { const b = new Uint8Array(Math.max(size, 13)); b.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20]); b.set([0xff, 0xd9], b.length - 2); return b; };
const run = () => ({ views: 0 }) as unknown as LiveRun;

describe("view_items, model availability & vision grants", () => {
  const { a, b } = picks();

  it("downscales local media, skips remote/unknown/oversized, enforces caps & live-run route guard", async () => {
    const scope = fixtureScope();
    const remoteOnly = getStore(scope).putItem(buildUserItem({ kind: "image", title: "Remote Only", payload: { media: { root: "remote", url: "https://cdn.example.test/remote.png" }, width: 800, height: 600 } }));
    const files: string[] = [];
    const out = await viewItems(scope, run(), [{ itemId: a }, { itemId: remoteOnly.id }, { itemId: "no-such-item" }], async (f) => (files.push(f), jpeg()));
    expect(out.images).toEqual([{ itemId: a, part: null, title: expect.any(String), width: 800, height: 600, mimeType: "image/jpeg", data: expect.any(String) }]);
    expect(out.skipped).toEqual([{ itemId: remoteOnly.id, part: null, reason: expect.stringContaining("remote") }, { itemId: "no-such-item", part: null, reason: "item not found" }]);
    expect(files[0]!.startsWith("/")).toBe(true);

    const capped = await viewItems(scope, run(), [{ itemId: a }, { itemId: b }], async () => jpeg(VIEW_MAX_BYTES - 100));
    expect([capped.images.length, capped.skipped[0]!.reason]).toEqual([1, expect.stringMatching(/byte cap/)]);
    const r = run();
    for (let i = 0; i < VIEW_MAX_CALLS; i++) await viewItems(scope, r, [{ itemId: a }], async () => jpeg());
    await expect(viewItems(scope, r, [{ itemId: a }], async () => jpeg())).rejects.toMatchObject({ status: 429 });
    await expect(viewItems(scope, { views: 0, tools: new Set(["search_library"]) } as unknown as LiveRun, [{ itemId: a }], async () => jpeg())).rejects.toMatchObject({ status: 403 });

    const tooWide = jpeg(); tooWide.set([0x08, 0x02, 0x58, 0x08, 0x00], 6);
    expect((await viewItems(scope, run(), [{ itemId: a }], async () => tooWide)).skipped[0]!.reason).toMatch(/not valid/);
    expect((await viewRoute.POST(post("/api/agent/view", { items: [{ itemId: a }] }, { "x-stash-agent-run": "r_" + "0".repeat(32) }))).status).toBe(403);
    expect((await viewRoute.POST(post("/api/agent/view", { items: [{ itemId: a }] }))).status).toBe(403);

    if (process.platform === "darwin") {
      const real = await viewItems(scope, run(), [{ itemId: a }], downscale);
      const img = inspectImage(Buffer.from(real.images[0]!.data, "base64"))!;
      expect(img.mime).toBe("image/jpeg");
      expect(Math.max(img.width, img.height)).toBeLessThanOrEqual(VIEW_MAX_SIDE);
    }
  });

  it("checks runner availability, GET /api/agent/models, and vision grants/fallback rules", async () => {
    const home = mkdtempSync(join(dir, "home-")), cfg = (s: Record<string, string>) => agentServerConfig({ ...s });
    expect(runnerAvailability("claude-cli", cfg({ STASH_CLAUDE_BIN: process.execPath }), home)).toEqual({ available: true, reason: null });
    expect(runnerAvailability("claude-cli", cfg({ STASH_CLAUDE_BIN: "/nonexistent/claude" }), home).available).toBe(false);
    const codex = cfg({ STASH_CODEX_BIN: process.execPath });
    expect(runnerAvailability("codex-cli", codex, home)).toEqual({ available: false, reason: expect.stringContaining("signed in") });
    mkdirSync(join(home, ".codex")); writeFileSync(join(home, ".codex", "auth.json"), "{}");
    expect(runnerAvailability("codex-cli", codex, home).available).toBe(true);
    expect(runnerAvailability("agy-cli", cfg({ STASH_AGY_BIN: "/nonexistent/agy" }), home).available).toBe(false);

    const body = AgentModelsResponseSchema.parse(await (await modelsRoute.GET(new Request(`${BASE}/api/agent/models`))).json());
    expect(body.models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.3-astra", "gemini-4-neon-high"]);
    expect(body.models.find((m) => m.id === "gpt-6.3-astra")).toMatchObject({ available: false, reason: expect.any(String) });
    expect(body.models.filter((m) => m.default).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
    expect(agentModels()).toHaveLength(4);

    const req: ChatRequest = { scope: { type: "canvas", canvasId: "c1" }, message: "hi", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } };
    for (const entry of AGENT_MODEL_REGISTRY) expect([allowedTools(req, entry.vision).has("view_items"), allowedTools(req, entry.vision).has("view_frame")]).toEqual([true, true]);
    expect([allowedTools(req, false).has("view_items"), allowedTools(req, false).has("get_item")]).toEqual([false, true]);
    expect(systemRules(req, false, false)).toContain("cannot see images");
    expect(systemRules(req, false, false)).not.toContain("call view_items");
    expect(systemRules(req, false, true)).toContain("call view_items");
  });
});
