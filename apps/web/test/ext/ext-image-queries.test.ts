// @vitest-environment node
/**
 * R10: the Saver's "Find similar in Stash House" query route. Image bytes in, an opaque handle out; nothing is added to
 * the library. Every Saver pairing (including ones made before this route existed) may use it. Synthetic images only.
 */
import { readdirSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { solidPng } from "../ephemeral/images";
import { tempStore } from "../agent/server/helpers";

tempStore("ext-image-queries");
const { getStore, createCredential, revokeCredential } = await import("@stash/data");
const media = await import("@/ephemeral/media");
const route = await import("@/app/api/ext/image-queries/route");
const { EXT_SCOPES } = await import("@/ext-server/guard");

const base = "http://127.0.0.1:5357", EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
const store = () => getStore(fixtureScope());
const pairing = (scopes: readonly string[] = EXT_SCOPES) => createCredential(store(), { kind: "extension", name: "Stash House Saver", browser: "chrome", scopes: [...scopes] });
const post = (t: string | null, bytes: Uint8Array, init: { type?: string; origin?: string | null; headers?: Record<string, string> } = {}) => {
  const headers: Record<string, string> = { "sec-fetch-site": "none", "content-type": init.type ?? "image/png", ...init.headers };
  const origin = init.origin === undefined ? EXT_ORIGIN : init.origin;
  if (origin !== null) headers.origin = origin;
  if (t) headers.authorization = `Bearer ${t}`;
  return route.POST(new Request(base + "/api/ext/image-queries", { method: "POST", headers, body: bytes as Uint8Array<ArrayBuffer> }));
};
const footprint = () => {
  const s = store();
  let files = 0; try { files = readdirSync(process.env.STASH_STORE_MEDIA!, { recursive: true }).length; } catch { /* none yet */ }
  return { items: s.listItems().length, boards: s.listBoards().length, files };
};

beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("POST /api/ext/image-queries", () => {
  it("F13: an undeclared-length body is refused while it is read once it passes 20 MB; the rest is never pulled", async () => {
    const { token } = pairing();
    const pulled = { chunks: 0, cancelled: false }, chunk = new Uint8Array(256 * 1024);
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled.chunks++; c.enqueue(chunk); }, cancel() { pulled.cancelled = true; } }, { highWaterMark: 0 });
    const headers = { "sec-fetch-site": "none", "content-type": "image/png", origin: EXT_ORIGIN, authorization: `Bearer ${token}` };
    const res = await route.POST(new Request(base + "/api/ext/image-queries", { method: "POST", headers, body, duplex: "half" } as RequestInit));
    expect([res.status, pulled.cancelled]).toEqual([413, true]);
    expect(pulled.chunks).toBeLessThanOrEqual(media.EPHEMERAL_MAX_BYTES / chunk.length + 2);
  });

  it("holds the image as a query for the pairing's own actor and writes nothing to the library", async () => {
    const { token } = pairing(), before = footprint();
    const res = await post(token, solidPng(64, 48, [10, 120, 200]));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body).toEqual({ imageQueryId: expect.stringMatching(/^iq_[0-9a-f]{48}$/), mime: "image/png", bytes: expect.any(Number), width: 64, height: 48, expiresAt: expect.any(String) });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(media.readEphemeral(fixtureScope(), body.imageQueryId, "query").width).toBe(64);
    expect(() => media.readEphemeral(fixtureScope(), body.imageQueryId, "attachment")).toThrow();
    expect(footprint()).toEqual(before);
  });

  it("serves pairings made before the route existed, and needs saves:create (every Saver pairing holds it)", async () => {
    expect(EXT_SCOPES).toContain("saves:create");
    expect((await post(pairing(["boards:read", "boards:create", "saves:create", "saves:read-own"]).token, solidPng(8, 8))).status).toBe(201);
    const narrow = await post(pairing(["boards:read"]).token, solidPng(8, 8));
    expect([narrow.status, (await narrow.json()).error]).toEqual([403, "forbidden: token lacks scope saves:create"]);
  });

  it("refuses without a pairing, a revoked pairing, a web page origin and cookies", async () => {
    const png = solidPng(8, 8), live = pairing(), gone = pairing();
    revokeCredential(store(), gone.credential.id);
    expect((await post(null, png)).status).toBe(401);
    expect((await post("shx_" + "z".repeat(43), png)).status).toBe(401);
    expect((await post(gone.token, png)).status).toBe(401);
    expect((await post(live.token, png, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post(live.token, png, { headers: { cookie: "a=b" } })).status).toBe(403);
    expect((await post(live.token, png, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  });

  it("answers clear errors for non-images, empty and oversized bodies, and SVG", async () => {
    const { token } = pairing(), before = footprint();
    expect((await post(token, new TextEncoder().encode("<html></html>"))).status).toBe(415);
    expect((await post(token, new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'), { type: "image/svg+xml" })).status).toBe(415);
    expect((await post(token, new Uint8Array(0))).status).toBe(400);
    expect((await post(token, solidPng(8, 8), { type: "application/json" })).status).toBe(400);
    const big = await post(token, new Uint8Array(media.EPHEMERAL_MAX_BYTES + 1));
    expect([big.status, (await big.json()).error]).toEqual([413, expect.stringMatching(/too large/)]);
    expect(footprint()).toEqual(before);
  });

  it("keeps at most four live query images per pairing and caps searches a day", async () => {
    const { token, credential } = pairing(), handles: string[] = [];
    for (let i = 0; i < 6; i++) handles.push((await (await post(token, solidPng(8 + i, 8))).json()).imageQueryId);
    const alive = handles.map((h) => { try { media.readEphemeral(fixtureScope(), h, "query"); return true; } catch { return false; } });
    expect(alive).toEqual([false, false, true, true, true, true]);
    const ledger = await import("@/assistant-server/ledger");
    expect(ledger.quotaUsed(store(), credential.id, "imageQueries")).toBe(6);
    expect(ledger.takeQuota(store(), credential.id, "imageQueries", route.EXT_IMAGE_QUERIES_PER_DAY, route.EXT_IMAGE_QUERIES_PER_DAY - 6)).toBe(true);
    const capped = await post(token, solidPng(8, 8));
    expect([capped.status, (await capped.json()).error]).toEqual([429, `limit reached: ${route.EXT_IMAGE_QUERIES_PER_DAY} image searches a day`]);
    const other = pairing(), kept = (await (await post(other.token, solidPng(9, 9))).json()).imageQueryId;
    expect((await post(other.token, new TextEncoder().encode("not an image"))).status).toBe(415);
    for (let i = 0; i < 3; i++) await post(other.token, solidPng(10 + i, 9));
    // A refused image never costs a live one: the first query is still the fourth live image.
    expect(media.readEphemeral(fixtureScope(), kept, "query").handle).toBe(kept);
  });
});
