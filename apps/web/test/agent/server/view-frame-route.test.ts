// @vitest-environment node
/**
 * N6 review W5: POST /api/agent/view with a `{ frames }` body, through the real route. The frame reader and the
 * renderer are mocked so no sync server or Chromium runs; every denial must leave both untouched.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";
import { post, tempStore } from "./helpers";

const dir = tempStore("view-frame-route");

/** A real 80x100 JPEG (same bytes as view-frame.test.ts). */
const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);

const reads: string[] = [];
const renders: string[] = [];
vi.mock("@/library/server/export/frame-source", async (orig) => ({
  ...(await orig<object>()),
  readFrame: vi.fn(async (canvasId: string, frameId: string) => {
    reads.push(`${canvasId}/${frameId}`);
    if (frameId === "other-canvas-frame") return null;
    return { frame: { id: frameId, name: `Frame ${frameId}`, width: 1080, height: 1350, makeType: "ad" }, children: [] };
  }),
}));
vi.mock("@stash/maker/export", async (orig) => ({
  ...(await orig<object>()),
  renderPage: vi.fn(async (r: { url: string }) => {
    renders.push(r.url);
    return { bytes: REAL_JPEG, contentType: "image/jpeg", blocked: [] };
  }),
}));

const route = await import("@/app/api/agent/view/route");
const { agentGlobals } = await import("@/agent-server/state");
const { fixtureScope } = await import("../../fixture-store");
type LiveRun = import("@/agent-server/state").LiveRun;

const RUN = "r_" + "f".repeat(32);
const headers = { "x-stash-agent-run": RUN };
function addRun(extra: Partial<LiveRun> = {}): LiveRun {
  const run = { runId: RUN, scope: "canvas:c1", storeScope: fixtureScope(), views: 0, tools: new Set(["view_items", "view_frame", "get_canvas"]), ...extra } as unknown as LiveRun;
  agentGlobals().runs.set(RUN, run);
  return run;
}

beforeEach(() => {
  reads.length = 0;
  renders.length = 0;
});
afterEach(() => {
  agentGlobals().runs.delete(RUN);
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const call = (body: unknown, h: Record<string, string> = headers) => route.POST(post("/api/agent/view", body, h));

describe("POST /api/agent/view { frames }", () => {
  it("renders frames of the live run's own canvas and returns real JPEGs", async () => {
    addRun();
    const res = await call({ frames: ["f1", "other-canvas-frame"] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(reads).toEqual(["c1/f1", "c1/other-canvas-frame"]);
    expect(renders).toHaveLength(1);
    expect(renders[0]).toMatch(/\/export\/frame\/c1\/f1\?snap=/);
    expect(body.images).toEqual([{ frameId: "f1", name: "Frame f1", width: 80, height: 100, mimeType: "image/jpeg", data: REAL_JPEG.toString("base64") }]);
    expect(body.skipped).toEqual([{ frameId: "other-canvas-frame", reason: "frame not found on this canvas" }]);
  });

  it("does not substitute a resting image for a timed view of a non-motion frame", async () => {
    addRun();
    const res = await call({ frames: ["a"], timesMs: [0] });
    expect(await res.json()).toMatchObject({ images: [], skipped: [{ frameId: "a", reason: expect.stringMatching(/motion frame/) }] });
    expect(renders).toEqual([]);
  });

  const denials: [string, () => unknown, Record<string, string>][] = [
    ["no run header", () => undefined, {}],
    ["an unknown run", () => undefined, headers],
    ["a closed run", () => addRun({ closed: true }), headers],
    ["a run without view_frame (no vision)", () => addRun({ tools: new Set(["get_canvas"]) }), headers],
    ["a library run", () => addRun({ scope: "library" }), headers],
  ];
  it.each(denials)("refuses %s with 403 and reads and renders nothing", async (_name, setup, h) => {
    setup();
    const res = await call({ frames: ["f1"] }, h);
    expect(res.status).toBe(403);
    expect(reads).toEqual([]);
    expect(renders).toEqual([]);
  });

  it("refuses google mode with 403 and reads nothing", async () => {
    addRun();
    for (const [k, v] of Object.entries({
      STASH_AUTH_MODE: "google",
      STASH_PUBLIC_ORIGIN: "https://fixture.test",
      STASH_GOOGLE_CLIENT_ID: "fixture",
      STASH_GOOGLE_CLIENT_SECRET: "fixture",
      STASH_OWNER_EMAIL: "fixture@example.test",
      STASH_WEB_PORT: "5540",
      STASH_SYNC_URL: "ws://127.0.0.1:5541",
      NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5541",
    }))
      vi.stubEnv(k, v);
    const res = await call({ frames: ["f1"] });
    expect(res.status).toBe(403);
    expect(reads).toEqual([]);
    expect(renders).toEqual([]);
  });

  it.each([
    ["an ungranted site", {frames:["a"], site:{act:0, progress:0.5}}],
    ["an invalid width", {frames:["a"], site:{width:500}}],
    ["a partial position", {frames:["a"], site:{act:0}}],
    ["an empty list", { frames: [] }],
    ["two timed frames", { frames: ["a", "b"], timesMs: [0] }],
    ["ten samples", { frames: ["a"], timesMs: Array(10).fill(0) }],
    ["negative time", { frames: ["a"], timesMs: [-1] }],
    ["more than 3 frames", { frames: ["a", "b", "c", "d"] }],
    ["a canvas id in the body", { frames: ["f1"], canvasId: "c2" }],
    ["frames and items together", { frames: ["f1"], items: [{ itemId: "x" }] }],
    ["an over-long id", { frames: ["x".repeat(101)] }],
  ])("refuses %s with 400 and reads nothing", async (_name, body) => {
    addRun();
    const res = await call(body);
    expect(res.status).toBe(400);
    expect(reads).toEqual([]);
  });

  it("answers 429 once the run's shared view cap is used, before reading", async () => {
    addRun({ views: 8 });
    const res = await call({ frames: ["f1"] });
    expect(res.status).toBe(429);
    expect(reads).toEqual([]);
  });
});
