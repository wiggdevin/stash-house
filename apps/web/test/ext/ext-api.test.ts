// @vitest-environment node
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { UPLOAD_MAX_BYTES } from "@stash/schema";
import { fixtureScope } from "../fixture-store";
import config, { PROXY_BODY_MAX } from "../../next.config";

const failCred = { next: false };
vi.mock("@stash/data", async (orig) => {
  const real = await orig<typeof import("@stash/data")>();
  return { ...real, createCredential: (...a: Parameters<typeof real.createCredential>) => { if (failCred.next) { failCred.next = false; throw new Error("SQLITE_BUSY"); } return real.createCredential(...a); } };
});
const dir = mkdtempSync(join(tmpdir(), "stash-ext-"));
process.env.STASH_DB = join(dir, "stash.db"); process.env.STASH_STORE_MEDIA = join(dir, "store"); delete process.env.STASH_EXT_IDS;

const { getStore, createCredential, revokeCredential, hashCredentialToken, reserveCredentialBytes, credentialBytesToday } = await import("@stash/data");
const { EXT_LIMITS, FORM_OVERHEAD, REPLAY_HEADER, SAVE_METHODS, saveFromExtension } = await import("@/ext-server/saves");
const { decidePair, pollPair, cancelPair, pendingPairs } = await import("@/ext-server/pairing");
const [pairStart, pairPoll, pairDecide, pairCancel, tokens, tokenRevoke, me, meRevoke, boards, saves, recent] = await Promise.all([
  import("@/app/api/ext/pair/start/route"), import("@/app/api/ext/pair/poll/route"), import("@/app/api/ext/pair/decide/route"),
  import("@/app/api/ext/pair/cancel/route"), import("@/app/api/ext/tokens/route"), import("@/app/api/ext/tokens/[id]/revoke/route"),
  import("@/app/api/ext/me/route"), import("@/app/api/ext/me/revoke/route"), import("@/app/api/ext/boards/route"),
  import("@/app/api/ext/saves/route"), import("@/app/api/ext/saves/recent/route"),
]);

const base = "http://127.0.0.1:5356", EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm", ALL_SCOPES = ["boards:read", "boards:create", "saves:create", "saves:read-own"];
const PNG = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex"));
const GIF = Uint8Array.from(Buffer.from("47494638396101000100800000000000ffffff21f90400000000002c00000000010001000002024401003b", "hex"));
type Init = { method?: string; token?: string | null; origin?: string | null; headers?: Record<string, string>; body?: BodyInit };
const extReq = (path: string, init: Init = {}) => {
  const method = init.method ?? "GET", headers: Record<string, string> = { "sec-fetch-site": "none", ...init.headers };
  const origin = init.origin === undefined ? (method === "GET" ? null : EXT_ORIGIN) : init.origin;
  if (origin !== null) headers.origin = origin;
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  return new Request(base + path, { method, headers, body: init.body });
};
const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const pageReq = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(base + path, { method: "POST", headers: { "content-type": "application/json", origin: base, "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) });
const meta = (over: Record<string, unknown> = {}) => ({ kind: "image", pageUrl: "https://example.com/gallery", pageTitle: "A gallery page", assetUrl: "https://cdn.example.com/a.png", alt: "a picture", width: 1, height: 1, method: "panel", clientSaveId: crypto.randomUUID(), extVersion: "0.1.0", ...over });
const saveForm = (m: unknown, file: Uint8Array | null = PNG) => { const f = new FormData(); f.set("meta", typeof m === "string" ? m : JSON.stringify(m)); if (file) f.set("file", new Blob([file as Uint8Array<ArrayBuffer>]), "a.png"); return f; };
const postSave = (tok: string | null, m: unknown, opts: { origin?: string | null; file?: Uint8Array | null; headers?: Record<string, string> } = {}) => saves.POST(extReq("/api/ext/saves", { method: "POST", token: tok, origin: opts.origin, headers: opts.headers, body: saveForm(m, opts.file === undefined ? PNG : opts.file) }));
const streamSave = (tok: string, body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) => saves.POST(new Request(base + "/api/ext/saves", { method: "POST", headers: { "sec-fetch-site": "none", origin: EXT_ORIGIN, authorization: `Bearer ${tok}`, "content-type": "multipart/form-data; boundary=x", ...headers }, body, duplex: "half" } as RequestInit));
const trackedBody = (chunk: Uint8Array, chunks: number) => {
  const state = { pulled: 0, bytes: 0 };
  const stream = new ReadableStream<Uint8Array>({ pull(c) { if (state.pulled >= chunks) return c.close(); state.pulled++; state.bytes += chunk.byteLength; c.enqueue(chunk); } }, { highWaterMark: 0 });
  return { state, stream };
};
const store = () => getStore(fixtureScope()), itemCount = () => store().listItems().length;
const uploads = () => { const f = join(dir, "store", "workspaces", "personal", "uploads"); return existsSync(f) ? readdirSync(f).length : 0; };
const freshToken = (scopes = ALL_SCOPES, now?: Date) => createCredential(store(), { kind: "extension", name: "test", browser: "chrome", scopes }, now);

let token = "", boardId = "";
beforeAll(() => { token = freshToken().token; boardId = store().createBoard({ title: "Ext board" }).id; });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(() => { store().close(); rmSync(dir, { recursive: true, force: true }); });

describe("meta, origin, token, and storage security", () => {
  it("validates meta, origin, bearer auth, expiry, scopes, renewal, self-revoke, and hashed storage", async () => {
    const res = await postSave(token, meta({ boardId }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect([body.item.rights.basis, body.item.provenance.source, body.item.provenance.sourceMeta.pageUrl]).toEqual(["unreviewed", "extension", "https://example.com/gallery"]);
    expect(body.saves).toEqual([expect.objectContaining({ boardId })]);
    for (const [k, v] of [["rights", { basis: "owned", commercialUse: true }], ["owned", true], ["tags", ["x"]], ["provenance", { source: "user" }]] as const) {
      const before = itemCount(); expect([(await postSave(token, meta({ [k]: v }))).status, itemCount()], k).toEqual([400, before]);
    }
    const extra = saveForm(meta()); extra.set("rights", '{"basis":"owned"}');
    expect([(await saves.POST(extReq("/api/ext/saves", { method: "POST", token, body: extra }))).status, (await postSave(token, "{not json")).status]).toEqual([400, 400]);

    for (const origin of ["https://evil.example", "chrome-extension://aaaabbbbccccddddeeeeffffgggghhhh", base, `${EXT_ORIGIN}.evil`, "null"]) {
      expect([(await postSave(token, meta(), { origin })).status, (await me.GET(extReq("/api/ext/me", { token, origin }))).status], origin).toEqual([403, 403]);
    }
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { cookie: "a=b" }, { host: "evil.example" }] as Record<string, string>[]) expect((await me.GET(extReq("/api/ext/me", { token, headers }))).status).toBe(403);
    expect([(await me.GET(extReq("/api/ext/me", { token }))).status, (await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", origin: "https://evil.example", ...json({ clientName: "Saver", browser: "chrome", challenge: "x".repeat(43) }) }))).status]).toEqual([200, 403]);

    expect([(await me.GET(extReq("/api/ext/me"))).status, (await postSave(null, meta())).status, (await recent.GET(extReq("/api/ext/saves/recent"))).status, (await me.GET(extReq("/api/ext/me", { token: "garbage" }))).status, (await me.GET(extReq("/api/ext/me", { token: "shx_" + "A".repeat(43) }))).status, (await me.GET(new Request(base + "/api/ext/me", { headers: { authorization: `Basic ${token}` } }))).status]).toEqual([401, 401, 401, 401, 401, 401]);
    const rev = freshToken();
    expect((await me.GET(extReq("/api/ext/me", { token: rev.token }))).status).toBe(200);
    revokeCredential(store(), rev.credential.id);
    expect([(await me.GET(extReq("/api/ext/me", { token: rev.token }))).status, (await postSave(rev.token, meta())).status, (await me.GET(extReq("/api/ext/me", { token: freshToken(ALL_SCOPES, new Date(Date.now() - 31 * 86_400_000)).token }))).status]).toEqual([401, 401, 401]);
    const limited = freshToken(["boards:read"]);
    expect([(await me.GET(extReq("/api/ext/me", { token: limited.token }))).status, (await postSave(limited.token, meta())).status, (await recent.GET(extReq("/api/ext/saves/recent", { token: limited.token }))).status]).toEqual([200, 403, 403]);
    expect(Date.parse((await (await me.GET(extReq("/api/ext/me", { token: freshToken(ALL_SCOPES, new Date(Date.now() - 10 * 86_400_000)).token }))).json()).expiresAt)).toBeGreaterThan(Date.now() + 29 * 86_400_000);

    const self = freshToken();
    expect([(await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST", token: self.token, origin: "https://evil.example" }))).status, (await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST" }))).status, (await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST", token: self.token }))).status]).toEqual([403, 401, 200]);
    expect([(await me.GET(extReq("/api/ext/me", { token: self.token }))).status, (await meRevoke.POST(extReq("/api/ext/me/revoke", { method: "POST", token: self.token }))).status, (await me.GET(extReq("/api/ext/me", { token }))).status]).toEqual([401, 401, 200]);
    const bytes = Buffer.concat([process.env.STASH_DB!, `${process.env.STASH_DB}-wal`].filter(existsSync).map((f) => readFileSync(f)));
    expect([bytes.includes(Buffer.from(token)), bytes.includes(Buffer.from(token.slice(4))), bytes.includes(Buffer.from(hashCredentialToken(token)))]).toEqual([false, false, true]);
  });
});

describe("pairing, cancel, collect retry, and framing", () => {
  const verifier = "v".repeat(20) + crypto.randomUUID(), challenge = createHash("sha256").update(verifier).digest("base64url");
  let clock = Date.now();
  beforeEach(() => { clock += 61_000; vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(clock); });
  const start = async (c = challenge) => { const r = await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", ...json({ clientName: "Stash House Saver", browser: "chrome", challenge: c }) })); expect(r.status).toBe(201); return (await r.json()) as { pairId: string; userCode: string; approveUrl: string }; };
  const poll = (pairId: string, v = verifier) => pairPoll.POST(extReq("/api/ext/pair/poll", { method: "POST", ...json({ pairId, verifier: v }) }));
  const decide = (pairId: string, approve: boolean, headers: Record<string, string> = {}) => pairDecide.POST(pageReq("/api/ext/pair/decide", { pairId, approve }, headers));
  const cancel = (body: unknown, origin = EXT_ORIGIN) => pairCancel.POST(extReq("/api/ext/pair/cancel", { method: "POST", origin, headers: { "sec-fetch-site": origin === EXT_ORIGIN ? "none" : "cross-site", "content-type": "application/json" }, body: JSON.stringify(body) }));

  it("handles rate limit, approve→collect→410, cancel, page guard, token list/revoke, and framing", async () => {
    for (let i = 0; i < 5; i++) await start();
    expect([(await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", ...json({ clientName: "x", browser: "chrome", challenge }) }))).status, (await pairStart.POST(extReq("/api/ext/pair/start", { method: "POST", ...json({ clientName: "x", browser: "chrome", challenge: "short" }) }))).status]).toEqual([429, 400]);

    clock += 61_000; vi.setSystemTime(clock);
    const p = await start();
    expect([p.userCode.match(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/) !== null, p.approveUrl, (await poll(p.pairId)).status]).toEqual([true, `${base}/connect-extension`, 202]);
    for (const h of [{ origin: EXT_ORIGIN, "sec-fetch-site": "none" }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }, { origin: "http://127.0.0.1:9999", "sec-fetch-site": "same-site" }]) expect((await decide(p.pairId, true, h)).status).toBe(403);
    expect([(await pairDecide.POST(new Request(base + "/api/ext/pair/decide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairId: p.pairId, approve: true }) }))).status, (await decide(p.pairId, true)).status, (await poll(p.pairId, "w".repeat(56))).status]).toEqual([403, 200, 403]);
    failCred.next = true;
    expect(() => pollPair(fixtureScope(), p.pairId, verifier, clock)).toThrow(/SQLITE_BUSY/);
    const got = await (await poll(p.pairId)).json();
    expect([/^shx_[A-Za-z0-9_-]{43}$/.test(got.token), got.scopes, (await me.GET(extReq("/api/ext/me", { token: got.token }))).status, (await poll(p.pairId)).status]).toEqual([true, ALL_SCOPES, 200, 410]);
    const list = await (await tokens.GET(new Request(base + "/api/ext/tokens", { headers: { "sec-fetch-site": "same-origin" } }))).json();
    expect([list.tokens.some((t: { id: string }) => t.id === got.tokenId), JSON.stringify(list).includes(got.token)]).toEqual([true, false]);
    expect([(await tokenRevoke.POST(extReq(`/api/ext/tokens/${got.tokenId}/revoke`, { method: "POST", ...json({}) }), { params: Promise.resolve({ id: got.tokenId }) })).status, (await tokenRevoke.POST(pageReq(`/api/ext/tokens/${got.tokenId}/revoke`, {}), { params: Promise.resolve({ id: got.tokenId }) })).status, (await me.GET(extReq("/api/ext/me", { token: got.token }))).status]).toEqual([403, 200, 401]);

    const p2 = await start(), p3 = await start();
    expect([(await decide(p2.pairId, false)).status, (await poll(p2.pairId)).status]).toEqual([200, 410]);
    clock += 5 * 60_000 + 1; vi.setSystemTime(clock);
    expect([(await poll(p3.pairId)).status, (await decide(p3.pairId, true)).status]).toEqual([410, 410]);

    const c1 = await start(), c2 = await start();
    expect([(await cancel({ pairId: c1.pairId, verifier }, "https://evil.example")).status, (await cancel({ pairId: c1.pairId, verifier: randomBytes(32).toString("base64url") })).status, (await cancel({ pairId: c1.pairId, verifier })).status]).toEqual([403, 403, 200]);
    expect([pendingPairs(clock).some((x) => x.id === c1.pairId), decidePair(c1.pairId, true, clock), (await cancel({ pairId: c1.pairId, verifier })).status]).toEqual([false, 410, 410]);
    decidePair(c2.pairId, true, clock);
    expect([cancelPair(c2.pairId, verifier, clock), pollPair(fixtureScope(), c2.pairId, verifier, clock).status, (await cancel({ pairId: "nope", verifier })).status]).toEqual([200, 410, 400]);
    const miss = await cancel({ pairId: `pr_${"a".repeat(32)}`, verifier });
    expect([miss.status, miss.headers.get("content-type")?.includes("application/json")]).toEqual([404, true]);
    const { proxy } = await import("@/proxy"), { NextRequest } = await import("next/server");
    const r1 = proxy(new NextRequest(base + "/connect-extension", { headers: { host: "127.0.0.1:5356" } })), r2 = proxy(new NextRequest(base + "/", { headers: { host: "127.0.0.1:5356" } }));
    expect([r1.headers.get("x-frame-options"), r1.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), r2.headers.get("x-frame-options"), r2.headers.get("content-security-policy")]).toEqual(["DENY", true, "SAMEORIGIN", "frame-ancestors 'self'"]);
  });
});

describe("saves, replay, dedupe, boards, recent, rollback, and limits", () => {
  const savedLimits = { ...EXT_LIMITS };
  afterEach(() => Object.assign(EXT_LIMITS, savedLimits));

  it("handles saves, replay dedupe, boards, recent, methods, caps, daily quota, and rollback", async () => {
    const m = meta({ boardId }), a = await (await postSave(token, m, { headers: { [REPLAY_HEADER]: m.clientSaveId as string } })).json();
    expect(existsSync(join(dir, "store", "workspaces", "personal", a.item.payload.media.path))).toBe(true);
    const up0 = uploads(), replay = await postSave(token, m, { headers: { [REPLAY_HEADER]: m.clientSaveId as string } });
    expect([replay.status, (await replay.json()).item.id, uploads(), credentialBytesToday(store(), freshToken().credential.id)]).toEqual([200, a.item.id, up0, 0]);
    const cred = freshToken().credential, baseMeta = { kind: "image" as const, pageUrl: "https://site.example.test/p/2", pageTitle: "Photo 2", assetUrl: "https://cdn.example.test/changing", width: 1, height: 1, boardId, method: "hover" as const, extVersion: "0.1.0" };
    const s1 = saveFromExtension(fixtureScope(), cred, { ...baseMeta, clientSaveId: crypto.randomUUID() }, PNG, Date.now());
    const s2 = saveFromExtension(fixtureScope(), cred, { ...baseMeta, clientSaveId: crypto.randomUUID() }, GIF, Date.now() + 1000);
    expect([s1.already, s2.already, s1.item.id !== s2.item.id]).toEqual([false, false, true]);

    expect([(await postSave(token, meta({ boardId: "nope" }))).status, (await postSave(token, meta(), { file: null })).status]).toEqual([404, 400]);
    const link = await postSave(token, meta({ kind: "link", assetUrl: undefined, width: undefined, height: undefined }), { file: null });
    const longTitle = "<img src=x onerror=alert(1)> " + "x".repeat(80);
    expect([link.status, (await link.json()).item.kind, (await (await postSave(token, meta({ pageTitle: longTitle }))).json()).item.title]).toEqual([201, "link", longTitle.slice(0, 48).trim()]);
    expect((await (await boards.GET(extReq("/api/ext/boards", { token }))).json()).boards.map((b: { id: string }) => b.id)).toContain(boardId);
    expect([(await boards.POST(extReq("/api/ext/boards", { method: "POST", token, ...json({ title: "From ext" }) }))).status, (await boards.POST(extReq("/api/ext/boards", { method: "POST", token, ...json({ title: "x", isPrivate: true }) }))).status]).toEqual([201, 400]);

    const other = freshToken().token, mine = await (await postSave(token, meta({ pageTitle: "Mine newest" }))).json();
    await postSave(other, meta({ pageTitle: "Not mine" }));
    const rec = await (await recent.GET(extReq("/api/ext/saves/recent?limit=3", { token }))).json();
    expect([rec.items.length, rec.items[0].id, rec.items.every((i: { rights: { basis: string }; title: string }) => i.rights.basis === "unreviewed" && i.title !== "Not mine"), SAVE_METHODS]).toEqual([3, mine.item.id, true, ["menu", "panel", "hover", "capture-visible", "capture-full", "capture-region"]]);
    for (const method of ["hover", "capture-visible", "capture-full", "capture-region"]) {
      const r = await postSave(token, meta({ method, assetUrl: method === "hover" ? "https://cdn.example.com/h.png" : undefined }));
      expect([r.status, (await r.json()).item.provenance.sourceMeta.method]).toEqual([201, method]);
    }
    expect([(await postSave(token, meta({ method: "auto" }))).status, config.experimental?.proxyClientMaxBodySize, EXT_LIMITS.imageMax, EXT_LIMITS.dailyBytes]).toEqual([400, PROXY_BODY_MAX, 25 * 1024 * 1024, 2 * 1024 * 1024 * 1024]);
    expect(PROXY_BODY_MAX).toBeGreaterThan(Math.max(EXT_LIMITS.bodyMax, UPLOAD_MAX_BYTES + FORM_OVERHEAD, EXT_LIMITS.imageMax + FORM_OVERHEAD));

    const rl = freshToken();
    for (let i = 0; i < 60; i++) expect((await postSave(rl.token, meta({ kind: "link", assetUrl: undefined, width: undefined, height: undefined }), { file: null })).status).toBe(201);
    const b1 = trackedBody(new Uint8Array(1024), 4);
    expect([(await streamSave(rl.token, b1.stream)).status, b1.state.pulled]).toEqual([429, 0]);

    EXT_LIMITS.bodyMax = 4096;
    const b2 = trackedBody(new Uint8Array(1024), 8), b3 = trackedBody(new Uint8Array(1024), 1000);
    expect([(await streamSave(freshToken().token, b2.stream, { "content-length": "8192" })).status, b2.state.pulled, (await streamSave(freshToken().token, b3.stream)).status]).toEqual([413, 0, 413]);
    expect(b3.state.bytes).toBeLessThanOrEqual(6144);
    EXT_LIMITS.imageMax = PNG.byteLength + 10;
    const big = new Uint8Array(PNG.byteLength + 11); big.set(PNG);
    expect([(await postSave(token, meta(), { file: big })).status, (await postSave(token, meta())).status]).toEqual([413, 201]);
    Object.assign(EXT_LIMITS, savedLimits);

    const qt = freshToken(), qm = meta(), first = await (await postSave(qt.token, qm, { headers: { [REPLAY_HEADER]: qm.clientSaveId as string } })).json();
    expect(reserveCredentialBytes(store(), qt.credential.id, EXT_LIMITS.dailyBytes - credentialBytesToday(store(), qt.credential.id), EXT_LIMITS.dailyBytes)).toBe(true);
    const b4 = trackedBody(new Uint8Array(1024), 4), rep = await streamSave(qt.token, b4.stream, { [REPLAY_HEADER]: qm.clientSaveId as string });
    expect([rep.status, (await rep.json()).item.id, b4.state.pulled, (await postSave(qt.token, meta(), { headers: { [REPLAY_HEADER]: crypto.randomUUID() } })).status, (await postSave(token, meta(), { headers: { [REPLAY_HEADER]: "nope" } })).status, (await postSave(token, meta(), { headers: { [REPLAY_HEADER]: crypto.randomUUID() } })).status]).toEqual([200, first.item.id, 0, 429, 400, 400]);

    const mid = freshToken(), framed = new Response(saveForm(meta())), bytes = new Uint8Array(await framed.arrayBuffer()), half = Math.floor(bytes.length / 2);
    let sent = 0;
    const midStream = new ReadableStream<Uint8Array>({ pull(c) { if (sent === 0) { c.enqueue(bytes.subarray(0, half)); sent = 1; } else if (sent === 1) { revokeCredential(store(), mid.credential.id); c.enqueue(bytes.subarray(half)); sent = 2; } else c.close(); } }, { highWaterMark: 0 });
    const f0 = uploads(), n0 = itemCount();
    expect([(await streamSave(mid.token, midStream, { "content-type": framed.headers.get("content-type")! })).status, uploads(), itemCount(), (await postSave(token, meta({ kind: "video" }))).status, uploads()]).toEqual([401, f0, n0, 400, f0]);
    const rb = freshToken();
    vi.spyOn(store(), "putItem").mockImplementationOnce(() => { throw new Error("disk full"); });
    expect([(await postSave(rb.token, meta())).status, credentialBytesToday(store(), rb.credential.id), uploads(), itemCount()]).toEqual([500, 0, f0, n0]);
    vi.spyOn(store(), "addSaves").mockImplementationOnce(() => { throw new Error("constraint"); });
    expect([(await postSave(rb.token, meta({ boardId }))).status, credentialBytesToday(store(), rb.credential.id), uploads(), itemCount()]).toEqual([500, 0, f0, n0]);
  });
});
