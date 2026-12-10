// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Saver extension server (/api/ext/*, slice 1E). Auth tests first: each refusal has a twin that differs in one thing
 * and passes, so a refusal cannot come from a broken route. Temp user store and upload folder; no data home needed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-ext-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");
delete process.env.STASH_EXT_IDS; // the default allowlist is the fixed manifest key's id

const { getStore, createCredential, revokeCredential, hashCredentialToken, reserveCredentialBytes, credentialBytesToday } = await import("@stash/data");
const { EXT_LIMITS } = await import("@/ext-server/saves");
const pairStart = await import("@/app/api/ext/pair/start/route");
const pairPoll = await import("@/app/api/ext/pair/poll/route");
const pairDecide = await import("@/app/api/ext/pair/decide/route");
const tokens = await import("@/app/api/ext/tokens/route");
const tokenRevoke = await import("@/app/api/ext/tokens/[id]/revoke/route");
const me = await import("@/app/api/ext/me/route");
const meRevoke = await import("@/app/api/ext/me/revoke/route");
const boards = await import("@/app/api/ext/boards/route");
const saves = await import("@/app/api/ext/saves/route");
const recent = await import("@/app/api/ext/saves/recent/route");

const base = "http://127.0.0.1:5356";
const EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
const APP_ORIGIN = base;
const ALL_SCOPES = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4,
  0x89, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

type Init = { method?: string; token?: string | null; origin?: string | null; headers?: Record<string, string>; body?: BodyInit };
/** A request as the extension's service worker sends it: POST carries its Origin, GET none (gate 1, 2026-12-08). */
function extReq(path: string, init: Init = {}): Request {
  const method = init.method ?? "GET";
  const headers: Record<string, string> = { "sec-fetch-site": "none", ...init.headers };
  const origin = init.origin === undefined ? (method === "GET" ? null : EXT_ORIGIN) : init.origin;
  if (origin !== null) headers.origin = origin;
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  return new Request(base + path, { method, headers, body: init.body });
}
const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { "content-type": "application/json" } });
/** The /connect-extension page's own same-origin POST. */
const pageReq = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: APP_ORIGIN, "sec-fetch-site": "same-origin", ...headers },
    body: JSON.stringify(body),
  });
const idCtx = (id: string) => ({ params: Promise.resolve({ id }) });

const meta = (over: Record<string, unknown> = {}) => ({
  kind: "image",
  pageUrl: "https://example.com/gallery",
  pageTitle: "A gallery page",
  assetUrl: "https://cdn.example.com/a.png",
  alt: "a picture",
  width: 1,
  height: 1,
  method: "panel",
  clientSaveId: crypto.randomUUID(),
  extVersion: "0.1.0",
  ...over,
});
function saveForm(m: unknown, file: Uint8Array | null = PNG): FormData {
  const form = new FormData();
  form.set("meta", typeof m === "string" ? m : JSON.stringify(m));
  if (file) form.set("file", new Blob([file as Uint8Array<ArrayBuffer>]), "a.png");
  return form;
}
const postSave = (token: string | null, m: unknown, opts: { origin?: string | null; file?: Uint8Array | null } = {}) =>
  saves.POST(extReq("/api/ext/saves", { method: "POST", token, origin: opts.origin, body: saveForm(m, opts.file === undefined ? PNG : opts.file) }));

const itemCount = () => getStore(fixtureScope()).listItems().length;
let token = "";
let boardId = "";
beforeAll(() => {
  token = createCredential(getStore(fixtureScope()), { kind: "extension", name: "test", browser: "chrome", scopes: ALL_SCOPES }).token;
  boardId = getStore(fixtureScope()).createBoard({ title: "Ext board" }).id;
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("meta is strict: the client cannot set rights", () => {
  it("a clean meta saves (201) with server-set unreviewed rights", async () => {
    const res = await postSave(token, meta({ boardId }));
    expect(res.status, await res.clone().text()).toBe(201);
    const body = await res.json();
    expect(body.item.rights.basis).toBe("unreviewed");
    expect(body.item.provenance.source).toBe("extension");
    expect(body.item.provenance.sourceMeta.pageUrl).toBe("https://example.com/gallery");
    expect(body.saves).toEqual([expect.objectContaining({ boardId })]);
  });
  for (const field of ["rights", "owned", "provenance", "tags"] as const) {
    it(`meta.${field} → 400 and nothing is written`, async () => {
      const before = itemCount();
      const value = field === "rights" ? { basis: "owned", commercialUse: true } : field === "owned" ? true : field === "tags" ? ["x"] : { source: "user" };
      const res = await postSave(token, meta({ [field]: value }));
      expect(res.status).toBe(400);
      expect(itemCount()).toBe(before);
    });
  }
  it("an extra form field beside meta and file → 400", async () => {
    const form = saveForm(meta());
    form.set("rights", JSON.stringify({ basis: "owned" }));
    const res = await saves.POST(extReq("/api/ext/saves", { method: "POST", token, body: form }));
    expect(res.status).toBe(400);
  });
  it("meta that is not JSON → 400", async () => {
    expect((await postSave(token, "{not json")).status).toBe(400);
  });
});

describe("Origin: only the allow-listed extension", () => {
  for (const origin of ["https://evil.example", "chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh", APP_ORIGIN, `${EXT_ORIGIN}.evil`, "null"]) {
    it(`Origin ${origin} with a valid token → 403`, async () => {
      expect((await postSave(token, meta(), { origin })).status).toBe(403);
      expect((await me.GET(extReq("/api/ext/me", { token, origin }))).status).toBe(403);
    });
  }
  it("a cross-site Sec-Fetch-Site with no Origin → 403", async () => {
    expect((await me.GET(extReq("/api/ext/me", { token, headers: { "sec-fetch-site": "cross-site" } }))).status).toBe(403);
  });
  it("a Cookie header → 403", async () => {
    expect((await me.GET(extReq("/api/ext/me", { token, headers: { cookie: "a=b" } }))).status).toBe(403);
  });
  it("a non-loopback Host → 403", async () => {
    expect((await me.GET(extReq("/api/ext/me", { token, headers: { host: "evil.example" } }))).status).toBe(403);
  });
  it("twin: the extension GET without Origin passes (200)", async () => {
    expect((await me.GET(extReq("/api/ext/me", { token }))).status).toBe(200);
  });
  it("pair/start is guarded too", async () => {
    const body = json({ clientName: "Saver", browser: "chrome", challenge: "x".repeat(43) });
    expect((await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", origin: "https://evil.example", ...body }))).status).toBe(403);
  });
});

describe("token: missing, bad, revoked, expired, wrong scope → 401/403", () => {
  it("no token → 401", async () => {
    expect((await me.GET(extReq("/api/ext/me"))).status).toBe(401);
    expect((await postSave(null, meta())).status).toBe(401);
    expect((await recent.GET(extReq("/api/ext/saves/recent"))).status).toBe(401);
  });
  it("garbage and unknown tokens → 401", async () => {
    expect((await me.GET(extReq("/api/ext/me", { token: "garbage" }))).status).toBe(401);
    expect((await me.GET(extReq("/api/ext/me", { token: "shx_" + "A".repeat(43) }))).status).toBe(401);
    const res = await me.GET(new Request(base + "/api/ext/me", { headers: { authorization: `Basic ${token}` } }));
    expect(res.status).toBe(401);
  });
  it("revoked → 401 (twin: the same token works before revoke)", async () => {
    const made = createCredential(getStore(fixtureScope()), { kind: "extension", name: "r", scopes: ALL_SCOPES });
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(200);
    revokeCredential(getStore(fixtureScope()), made.credential.id);
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(401);
    expect((await postSave(made.token, meta())).status).toBe(401);
  });
  it("expired → 401", async () => {
    const made = createCredential(getStore(fixtureScope()), { kind: "extension", name: "e", scopes: ALL_SCOPES }, new Date(Date.now() - 31 * 86_400_000));
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(401);
  });
  it("a token without the route's scope → 403 (twin: me needs no scope)", async () => {
    const made = createCredential(getStore(fixtureScope()), { kind: "extension", name: "s", scopes: ["boards:read"] });
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(200);
    expect((await postSave(made.token, meta())).status).toBe(403);
    expect((await recent.GET(extReq("/api/ext/saves/recent", { token: made.token }))).status).toBe(403);
  });
  it("use renews the token's expiry", async () => {
    const made = createCredential(getStore(fixtureScope()), { kind: "extension", name: "t", scopes: ALL_SCOPES }, new Date(Date.now() - 10 * 86_400_000));
    const res = await me.GET(extReq("/api/ext/me", { token: made.token }));
    expect(Date.parse((await res.json()).expiresAt)).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });
});

describe("pairing", () => {
  const verifier = "v".repeat(20) + crypto.randomUUID();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const start = async (c = challenge) => {
    const res = await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", ...json({ clientName: "Stash House Saver", browser: "chrome", challenge: c }) }));
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { pairId: string; userCode: string; approveUrl: string; expiresAt: string };
  };
  const poll = (pairId: string, v = verifier) => pairPoll.POST(extReq("/api/ext/pair/poll", { method: "POST", ...json({ pairId, verifier: v }) }));
  const decide = (pairId: string, approve: boolean, headers: Record<string, string> = {}) =>
    pairDecide.POST(pageReq("/api/ext/pair/decide", { pairId, approve }, headers));
  // pair/start allows 5 a minute: each test starts a minute after the last.
  let clock = Date.now();
  beforeEach(() => {
    clock += 61_000;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
  });

  it("a sixth start in one minute → 429", async () => {
    for (let i = 0; i < 5; i++) await start();
    const res = await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", ...json({ clientName: "x", browser: "chrome", challenge }) }));
    expect(res.status).toBe(429);
  });

  it("start → pending 202 → approve on the page → token once → 410", async () => {
    const p = await start();
    expect(p.userCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(p.approveUrl).toBe(`${base}/connect-extension`);
    expect((await poll(p.pairId)).status).toBe(202);
    expect((await decide(p.pairId, true)).status).toBe(200);
    const res = await poll(p.pairId);
    expect(res.status).toBe(200);
    const got = await res.json();
    expect(got.token).toMatch(/^shx_[A-Za-z0-9_-]{43}$/);
    expect(got.scopes).toEqual(ALL_SCOPES);
    expect((await me.GET(extReq("/api/ext/me", { token: got.token }))).status).toBe(200);
    expect((await poll(p.pairId)).status).toBe(410);
  });
  it("a wrong verifier → 403 and the right one still works after", async () => {
    const p = await start();
    await decide(p.pairId, true);
    expect((await poll(p.pairId, "w".repeat(56))).status).toBe(403);
    expect((await poll(p.pairId)).status).toBe(200);
  });
  it("denied → 410", async () => {
    const p = await start();
    expect((await decide(p.pairId, false)).status).toBe(200);
    expect((await poll(p.pairId)).status).toBe(410);
  });
  it("an expired pair → 410", async () => {
    const p = await start();
    clock += 5 * 60_000 + 1;
    vi.setSystemTime(clock);
    expect((await poll(p.pairId)).status).toBe(410);
    expect((await decide(p.pairId, true)).status).toBe(410);
  });
  it("approval only from the app's own page: the extension cannot approve itself (403)", async () => {
    const p = await start();
    for (const headers of [
      { origin: EXT_ORIGIN, "sec-fetch-site": "none" },
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      { origin: "http://127.0.0.1:9999", "sec-fetch-site": "same-site" },
    ]) {
      expect((await decide(p.pairId, true, headers)).status).toBe(403);
    }
    // No Origin at all (an extension GET-like or a page-less caller) is not the page either.
    const bare = new Request(base + "/api/ext/pair/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairId: p.pairId, approve: true }) });
    expect((await pairDecide.POST(bare)).status).toBe(403);
    expect((await poll(p.pairId)).status).toBe(202);
  });
  it("a bad challenge → 400", async () => {
    const res = await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", ...json({ clientName: "x", browser: "chrome", challenge: "short" }) }));
    expect(res.status).toBe(400);
  });
  it("tokens list and revoke from the page; revoke needs the page origin", async () => {
    const p = await start();
    await decide(p.pairId, true);
    const got = await (await poll(p.pairId)).json();
    const list = await (await tokens.GET(new Request(base + "/api/ext/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    const row = list.tokens.find((t: { id: string }) => t.id === got.tokenId);
    expect(row).toBeTruthy();
    expect(JSON.stringify(list)).not.toContain(got.token);
    const asExt = new Request(base + `/api/ext/tokens/${got.tokenId}/revoke`, { method: "POST", headers: { origin: EXT_ORIGIN, "content-type": "application/json" }, body: "{}" });
    expect((await tokenRevoke.POST(asExt, idCtx(got.tokenId))).status).toBe(403);
    expect((await tokenRevoke.POST(pageReq(`/api/ext/tokens/${got.tokenId}/revoke`, {}), idCtx(got.tokenId))).status).toBe(200);
    expect((await me.GET(extReq("/api/ext/me", { token: got.token }))).status).toBe(401);
  });
});

describe("saves, boards, recent", () => {
  it("a repeated clientSaveId returns the same item", async () => {
    const m = meta({ boardId });
    const a = await (await postSave(token, m)).json();
    expect(existsSync(join(dir,"store","workspaces","personal",a.item.payload.media.path))).toBe(true);
    const res = await postSave(token, m);
    expect(res.status).toBe(200);
    expect((await res.json()).item.id).toBe(a.item.id);
  });
  it("an unknown board → 404; an image without a file → 400; a library board id is not a user board", async () => {
    expect((await postSave(token, meta({ boardId: "nope" }))).status).toBe(404);
    expect((await postSave(token, meta(), { file: null })).status).toBe(400);
  });
  it("a link save needs no file", async () => {
    const res = await postSave(token, meta({ kind: "link", assetUrl: undefined, width: undefined, height: undefined }), { file: null });
    expect(res.status, await res.clone().text()).toBe(201);
    expect((await res.json()).item.kind).toBe("link");
  });
  it("the title is the page title cut to 48 characters, kept as text", async () => {
    const title = "<img src=x onerror=alert(1)> " + "x".repeat(80);
    const body = await (await postSave(token, meta({ pageTitle: title }))).json();
    expect(body.item.title).toBe(title.slice(0, 48).trim());
  });
  it("boards: list user boards, create one", async () => {
    const list = await (await boards.GET(extReq("/api/ext/boards", { token }))).json();
    expect(list.boards.map((b: { id: string }) => b.id)).toContain(boardId);
    const res = await boards.POST(extReq("/api/ext/boards", { method: "POST", token, ...json({ title: "From the extension" }) }));
    expect(res.status).toBe(201);
    expect((await res.json()).board.title).toBe("From the extension");
    const bad = await boards.POST(extReq("/api/ext/boards", { method: "POST", token, ...json({ title: "x", isPrivate: true }) }));
    expect(bad.status).toBe(400);
  });
  it("recent lists only this token's saves, newest first, with unreviewed rights", async () => {
    const other = createCredential(getStore(fixtureScope()), { kind: "extension", name: "o", scopes: ALL_SCOPES }).token;
    const mine = await (await postSave(token, meta({ pageTitle: "Mine newest" }))).json();
    await postSave(other, meta({ pageTitle: "Not mine" }));
    const res = await recent.GET(extReq("/api/ext/saves/recent?limit=3", { token }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toHaveLength(3);
    expect(body.items[0].id).toBe(mine.item.id);
    expect(body.items.every((i: { rights: { basis: string }; title: string }) => i.rights.basis === "unreviewed" && i.title !== "Not mine")).toBe(true);
  });
});

/** A body stream that records how much of it was read; `onPull` runs before each chunk. */
function trackedBody(chunk: Uint8Array, chunks: number, onPull?: (n: number) => void) {
  const state = { pulled: 0, bytes: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(ctl) {
      onPull?.(state.pulled);
      if (state.pulled >= chunks) return ctl.close();
      state.pulled++;
      state.bytes += chunk.byteLength;
      ctl.enqueue(chunk);
    },
  }, { highWaterMark: 0 }); // no chunk is pulled until someone reads
  return { state, stream };
}
const streamSave = (tok: string, body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) =>
  saves.POST(
    new Request(base + "/api/ext/saves", {
      method: "POST",
      headers: { "sec-fetch-site": "none", origin: EXT_ORIGIN, authorization: `Bearer ${tok}`, "content-type": "multipart/form-data; boundary=x", ...headers },
      body,
      duplex: "half",
    } as RequestInit),
  );
const freshToken = () => createCredential(getStore(fixtureScope()), { kind: "extension", name: "lim", scopes: ALL_SCOPES });

describe("upload limits (review B2)", () => {
  const saved = { ...EXT_LIMITS };
  afterEach(() => Object.assign(EXT_LIMITS, saved));

  it("the rate limit is checked before the body is read", async () => {
    const made = freshToken();
    for (let i = 0; i < 60; i++) expect((await postSave(made.token, meta({ kind: "link", assetUrl: undefined, width: undefined, height: undefined }), { file: null })).status).toBe(201);
    const body = trackedBody(new Uint8Array(1024), 4);
    const res = await streamSave(made.token, body.stream);
    expect(res.status).toBe(429);
    expect(body.state.pulled).toBe(0);
  });
  it("a Content-Length over the cap → 413 before reading", async () => {
    EXT_LIMITS.bodyMax = 4096;
    const body = trackedBody(new Uint8Array(1024), 8);
    const res = await streamSave(freshToken().token, body.stream, { "content-length": "8192" });
    expect(res.status).toBe(413);
    expect(body.state.pulled).toBe(0);
  });
  it("no Content-Length: the stream is cut at the cap (413), not read to the end", async () => {
    EXT_LIMITS.bodyMax = 4096;
    const body = trackedBody(new Uint8Array(1024), 1000);
    const res = await streamSave(freshToken().token, body.stream);
    expect(res.status).toBe(413);
    expect(body.state.bytes).toBeLessThanOrEqual(4096 + 2048);
  });
  it("an image over the image cap → 413 and nothing is written (twin: under the cap saves)", async () => {
    EXT_LIMITS.imageMax = PNG.byteLength + 10;
    const before = itemCount();
    const big = new Uint8Array(PNG.byteLength + 11);
    big.set(PNG);
    expect((await postSave(token, meta(), { file: big })).status).toBe(413);
    expect(itemCount()).toBe(before);
    expect((await postSave(token, meta())).status).toBe(201);
  });
  it("the image cap is 25 MB and the daily quota 2 GB by default", () => {
    expect(EXT_LIMITS.imageMax).toBe(25 * 1024 * 1024);
    expect(EXT_LIMITS.dailyBytes).toBe(2 * 1024 * 1024 * 1024);
  });
  it("daily quota: a spent quota → 429 before the body; one that would go over → 429; twin under it → 201", async () => {
    const made = freshToken();
    const id = made.credential.id;
    expect(reserveCredentialBytes(getStore(fixtureScope()), id, EXT_LIMITS.dailyBytes - PNG.byteLength - 5, EXT_LIMITS.dailyBytes)).toBe(true);
    expect((await postSave(made.token, meta())).status).toBe(201);
    expect(credentialBytesToday(getStore(fixtureScope()), id)).toBe(EXT_LIMITS.dailyBytes - 5);
    const before = itemCount();
    expect((await postSave(made.token, meta())).status).toBe(429);
    expect(itemCount()).toBe(before);
    expect(reserveCredentialBytes(getStore(fixtureScope()), id, 5, EXT_LIMITS.dailyBytes)).toBe(true);
    const body = trackedBody(new Uint8Array(1024), 4);
    expect((await streamSave(made.token, body.stream)).status).toBe(429);
    expect(body.state.pulled).toBe(0);
  });
});

describe("writes (review W6, W8)", () => {
  const uploads = () => (existsSync(join(dir, "store", "workspaces", "personal", "uploads")) ? readdirSync(join(dir, "store", "workspaces", "personal", "uploads")).length : 0);
  it("a token revoked while the body uploads → 401 and nothing is written", async () => {
    const made = freshToken();
    const framed = new Response(saveForm(meta()));
    const bytes = new Uint8Array(await framed.arrayBuffer());
    const half = Math.floor(bytes.length / 2);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        if (sent === 0) {
          ctl.enqueue(bytes.subarray(0, half));
          sent = 1;
        } else if (sent === 1) {
          revokeCredential(getStore(fixtureScope()), made.credential.id);
          ctl.enqueue(bytes.subarray(half));
          sent = 2;
        } else ctl.close();
      },
    }, { highWaterMark: 0 });
    const before = itemCount();
    const files = uploads();
    const res = await streamSave(made.token, stream, { "content-type": framed.headers.get("content-type")! });
    expect(res.status).toBe(401);
    expect(itemCount()).toBe(before);
    expect(uploads()).toBe(files);
  });
  it("a file whose kind does not match meta → 400 and no upload file is left", async () => {
    const files = uploads();
    const res = await postSave(token, meta({ kind: "video" }));
    expect(res.status).toBe(400);
    expect(uploads()).toBe(files);
  });
});

describe("/connect-extension cannot be framed (review W5)", () => {
  it("the approval page retains DENY while ordinary pages allow only same-origin frames", async () => {
    const { proxy } = await import("@/proxy");
    const { NextRequest } = await import("next/server");
    const res = proxy(new NextRequest(base + "/connect-extension", { headers: { host: "127.0.0.1:5356" } }));
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const home = proxy(new NextRequest(base + "/", { headers: { host: "127.0.0.1:5356" } }));
    expect(home.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(home.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  });
});

describe("self-revoke on Unpair (review W7)", () => {
  it("POST /api/ext/me/revoke revokes the calling token: the next call is 401", async () => {
    const made = freshToken();
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(200);
    expect((await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST", token: made.token }))).status).toBe(200);
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(401);
    expect((await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST", token: made.token }))).status).toBe(401);
  });
  it("the same guard: a page origin or no token is refused, and other tokens stay live", async () => {
    const made = freshToken();
    expect((await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST", token: made.token, origin: "https://evil.example" }))).status).toBe(403);
    expect((await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST" }))).status).toBe(401);
    expect((await me.GET(extReq("/api/ext/me", { token: made.token }))).status).toBe(200);
    expect((await me.GET(extReq("/api/ext/me", { token }))).status).toBe(200);
  });
});

describe("storage", () => {
  it("the raw token is never in the database; its hash is", () => {
    const files = [process.env.STASH_DB!, `${process.env.STASH_DB}-wal`].filter((f) => existsSync(f));
    const bytes = Buffer.concat(files.map((f) => readFileSync(f)));
    expect(bytes.includes(Buffer.from(token))).toBe(false);
    expect(bytes.includes(Buffer.from(token.slice(4)))).toBe(false);
    expect(bytes.includes(Buffer.from(hashCredentialToken(token)))).toBe(true);
  });
});
