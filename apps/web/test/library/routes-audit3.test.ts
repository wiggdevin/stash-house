// @vitest-environment node
/**
 * Audit 2026-12-15 (wave 3), route rules from CONTRACT "Caller check" and "API": /api/canvases runs the caller check,
 * an empty query key beside similarTo is 400, telemetry reads the first of a repeated query param, POST /api/makes
 * answers 404 for an unknown canvas in open mode, and the storyboard and app-flow sheet pages are loopback only.
 * No library data, no sync server.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-routes-audit3-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");
process.env.STASH_CANVAS_DB = join(dir, "canvas.db");

const canvases = await import("@/app/api/canvases/route");
const items = await import("@/app/api/items/route");
const telemetry = await import("@/app/api/agent/telemetry/route");
const makes = await import("@/app/api/makes/route");
const { remoteRouteAllowed } = await import("@/lib/auth/remote-routes");

const BASE = "http://127.0.0.1:5351";
const host = "127.0.0.1:5351";
const json = { "content-type": "application/json" };

describe("/api/canvases calls rejectForeignCaller", () => {
  const foreign: Record<string, string>[] = [{ origin: "http://127.0.0.1:3000" }, { "sec-fetch-site": "cross-site" }];
  it.each(foreign)("GET from another site is 403 (%o)", async (headers) => {
    expect((await canvases.GET(new Request(BASE + "/api/canvases", { headers: { host, ...headers } }))).status).toBe(403);
  });
  it.each(foreign)("POST from another site is 403 and adds no canvas (%o)", async (headers) => {
    const res = await canvases.POST(new Request(BASE + "/api/canvases", { method: "POST", headers: { host, ...json, ...headers }, body: JSON.stringify({ title: "x" }) }));
    expect(res.status).toBe(403);
    const list = (await (await canvases.GET(new Request(BASE + "/api/canvases", { headers: { host } }))).json()) as { canvases: unknown[] };
    expect(list.canvases).toEqual([]);
  });
  it("a same-origin POST still works", async () => {
    const res = await canvases.POST(new Request(BASE + "/api/canvases", { method: "POST", headers: { host, ...json, origin: BASE }, body: JSON.stringify({ title: "Mine" }) }));
    expect(res.status).toBe(201);
  });
});

describe("GET /api/items with similarTo", () => {
  it("an empty query key beside similarTo is 400 naming it", async () => {
    const res = await items.GET(new Request(BASE + "/api/items?similarTo=x&=extra", { headers: { host } }));
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("(empty key)");
  });
});

describe("GET /api/agent/telemetry", () => {
  it("a repeated format uses the first value", async () => {
    const res = await telemetry.GET(new Request(BASE + "/api/agent/telemetry?format=json&format=jsonl", { headers: { host } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toHaveProperty("records");
  });
});

describe("POST /api/makes in open mode", () => {
  it("an unregistered canvas is 404, not 503", async () => {
    const res = await makes.POST(new Request(BASE + "/api/makes", { method: "POST", headers: { host, ...json }, body: JSON.stringify({ canvasId: "nocanvas", frameId: "f1", makeType: "ad", title: "x" }) }));
    expect(res.status).toBe(404);
  });
});

describe("remote table", () => {
  it.each(["/export/storyboard/c1/m1", "/export/app-flow/c1/m1"])("%s is loopback only", (path) => {
    expect(remoteRouteAllowed(path, "GET")).toBe(false);
  });
});
