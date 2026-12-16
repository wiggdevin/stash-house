// @vitest-environment node
/**
 * Spec 3E: POST /api/uploads/from-url. The fetch goes to a local fixture server through the fetcher's injectable
 * resolver, address check and port (no public internet). The guard cases use the real route; the fetch cases use the
 * same handler with fixture fetch deps. Refusal cases keep the real address check.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { UploadResponseSchema } from "@stash/schema";
import { gif, httpServer, listen, png } from "../assistant/fixtures";

const { isBlockedAddress, takeFetchSlot, FETCH_LIMITS } = await import("@/assistant-server/fetch-image");
const { fromUrlHandler, OWNER_UI_SLOT } = await import("@/app/api/uploads/from-url/handler");
const route = await import("@/app/api/uploads/from-url/route");
const fileRoute = await import("@/app/api/uploads/route");

const base = "http://127.0.0.1:5620";
let port = 0;
let server: http.Server;
let gate: Promise<void> | null = null;
const hits: string[] = [];

beforeAll(async () => {
  server = httpServer(async (req, res) => {
    hits.push(req.url ?? "");
    if (gate) await gate;
    if (req.url?.includes("/text")) {
      res.writeHead(200, { "content-type": "image/png" });
      return res.end("<html>not an image</html>");
    }
    if (req.url?.includes("/huge")) {
      res.writeHead(200, { "content-type": "image/gif", "content-length": String(FETCH_LIMITS.maxBytes + 1) });
      return res.end();
    }
    if (req.url?.includes("/wide")) {
      res.writeHead(200, { "content-type": "image/gif" });
      return res.end(gif(20_000, 10));
    }
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png(3, 2));
  });
  port = await listen(server);
});
afterAll(() => server.close());
afterEach(() => {
  gate = null;
  vi.unstubAllEnvs();
});

const fixtureFetch = {
  resolve: async (h: string) => (h === "img.test" ? [{ address: "::1", family: 6 as const }] : []),
  isBlocked: (ip: string) => (ip === "::1" ? false : isBlockedAddress(ip)),
  connectPort: () => port,
};
const on = fromUrlHandler({ switchedOn: () => true, fetch: fixtureFetch });
/** Real address rules: only the resolver is local, so a name never reaches DNS. */
const strict = fromUrlHandler({ switchedOn: () => true, fetch: { resolve: async () => [{ address: "127.0.0.1", family: 4 }] } });

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(base + "/api/uploads/from-url", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const FOREIGN = { origin: "https://evil.example", "sec-fetch-site": "cross-site" };

function files(dir = process.env.STASH_STORE_MEDIA!): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)])).filter((f) => f.includes("/uploads/"));
}
let n = 0;
const url = (path = "a.png") => `http://img.test/${++n}/${path}`;
/** Both owner-UI slots are free (taken and given straight back). */
function slotsFree(): boolean {
  const a = takeFetchSlot(OWNER_UI_SLOT);
  const b = takeFetchSlot(OWNER_UI_SLOT);
  a?.();
  b?.();
  return Boolean(a && b);
}

describe("guards", () => {
  it("is switched off unless STASH_ASSISTANT_SAVE_URL=1 (503)", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "");
    const res = await route.POST(post({ url: url() }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "saving by web address is switched off" });
    expect(hits.length).toBe(0);
  });

  for (const [label, headers] of [
    ["a foreign Origin", { origin: "https://evil.example" }],
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["both", FOREIGN],
  ] as const) {
    it(`refuses ${label} exactly as the file upload route does`, async () => {
      vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
      const before = files().length;
      const mine = await route.POST(post({ url: url() }, headers));
      const form = new FormData();
      form.set("file", new Blob([png(1, 1) as Uint8Array<ArrayBuffer>]), "a.png");
      const theirs = await fileRoute.POST(new Request(base + "/api/uploads", { method: "POST", headers, body: form }));
      expect(theirs.status).toBe(403);
      expect(mine.status).toBe(theirs.status);
      expect(await mine.json()).toEqual(await theirs.json());
      expect(files().length).toBe(before);
      expect(hits.length).toBe(0);
    });
  }

  it("refuses a body that is not {url}", async () => {
    expect((await on(post({ url: url(), extra: 1 }))).status).toBe(400);
    expect((await on(post({}))).status).toBe(400);
    expect(slotsFree()).toBe(true);
  });
});

describe("refusals (real address rules)", () => {
  for (const [label, address] of [
    ["loopback", "http://127.0.0.1/a.png"],
    ["loopback name", "http://localhost/a.png"],
    ["private", "http://192.168.1.10/a.png"],
    ["tailnet CGNAT", "http://100.100.100.100/a.png"],
    ["tailnet name", "http://box.tail1234.ts.net/a.png"],
    ["a public name that resolves to loopback", "http://img.example.com/a.png"],
    ["this app's own port", "http://127.0.0.1:5620/favicon.ico"],
  ] as const) {
    it(`refuses ${label} with 400 and stores nothing`, async () => {
      const before = files().length;
      const res = await strict(post({ url: address }));
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toMatch(/^(the address is not public|only ports 80 and 443)$/);
      expect(files().length).toBe(before);
      expect(slotsFree()).toBe(true);
    });
  }

  it("refuses bytes that are not an image (415), stores nothing, never echoes the body", async () => {
    const before = files().length;
    const res = await on(post({ url: url("text") }));
    expect(res.status).toBe(415);
    const text = await res.text();
    expect(text).not.toContain("html");
    expect(JSON.parse(text)).toEqual({ error: "not an image (PNG, JPEG, WebP, GIF or AVIF)" });
    expect(files().length).toBe(before);
    expect(slotsFree()).toBe(true);
  });

  it("refuses a body over 25 MB (413) and an image over the pixel cap (400), storing nothing", async () => {
    const before = files().length;
    const big = await on(post({ url: url("huge") }));
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "larger than 25 MB" });
    const wide = await on(post({ url: url("wide") }));
    expect(wide.status).toBe(400);
    expect(files().length).toBe(before);
    expect(slotsFree()).toBe(true);
  });
});

describe("success", () => {
  it("stores exactly one upload and answers the file route's shape", async () => {
    const before = files();
    const res = await on(post({ url: url() }));
    expect(res.status).toBe(201);
    const body = UploadResponseSchema.parse(await res.json());
    expect(Object.keys(body).sort()).toEqual(["bytes", "kind", "media", "mime"]);
    expect(body).toMatchObject({ kind: "image", mime: "image/png", bytes: png(3, 2).byteLength });
    expect(body.media.path).toMatch(/^uploads\/u_[0-9a-f]{32}\.png$/);
    const added = files().filter((f) => !before.includes(f));
    expect(added).toHaveLength(1);
    expect(added[0]!.endsWith(body.media.path)).toBe(true);
    expect(slotsFree()).toBe(true);
  });
});

describe("load", () => {
  it("a third fetch at once gets 429; the slots come back after each fetch", async () => {
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const first = on(post({ url: url() }));
    const second = on(post({ url: url() }));
    await vi.waitFor(() => {
      const probe = takeFetchSlot(OWNER_UI_SLOT);
      probe?.();
      expect(probe).toBeNull();
    });
    const third = await on(post({ url: url() }));
    expect(third.status).toBe(429);
    open();
    expect((await first).status).toBe(201);
    expect((await second).status).toBe(201);
    expect(slotsFree()).toBe(true);
    expect((await on(post({ url: url() }))).status).toBe(201);
  });
});
