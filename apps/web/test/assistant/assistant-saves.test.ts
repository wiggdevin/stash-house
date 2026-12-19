// @vitest-environment node
import { existsSync, readdirSync, statSync } from "node:fs";
import type http from "node:http";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { httpServer, listen, png } from "./fixtures";

const { getStore, createCredential, revokeCredential, credentialBytesToday, claimAssistantSave, countAssistantSave, assistantClaimExists, assistantUsageToday, reserveCredentialBytes, releaseCredentialBytes } = await import("@stash/data");
const { saveImageUrl, saveKey } = await import("@/assistant-server/saves");
const { isBlockedAddress } = await import("@/assistant-server/fetch-image");
const guard = await import("@/assistant-server/guard"), savesRoute = await import("@/app/api/assistant/saves/route");

const base = "http://127.0.0.1:5590", hits: string[] = [];
let port = 0, server: http.Server, gate: Promise<void> | null = null, n = 0;
beforeAll(async () => {
  server = httpServer(async (req, res) => {
    hits.push(req.url ?? ""); if (gate) await gate;
    if (req.url?.startsWith("/missing")) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "image/png" }).end(png(3, 2));
  });
  port = await listen(server);
});
afterAll(() => server.close());
beforeEach(() => { vi.stubEnv("STASH_AUTH_MODE", "open"); guard.resetAssistantRateForTests(); gate = null; });
afterEach(() => vi.unstubAllEnvs());

const fetchDeps = (over: { resolve?: (h: string) => Promise<{ address: string; family: 4 | 6 }[]> } = {}) => ({
  resolve: over.resolve ?? (async (h: string) => (h === "img.test" ? [{ address: "::1", family: 6 as const }] : [])),
  isBlocked: (ip: string) => (ip === "::1" ? false : isBlockedAddress(ip)), connectPort: () => port,
});
const store = () => getStore(fixtureScope()), on = { switchedOn: true, fetch: fetchDeps() };
const cred = () => createCredential(store(), { kind: "assistant", name: "Test client", scopes: ["library:read", "boards:read", "saves:create"] });
const itemCount = () => (store().prepare("SELECT count(*) AS n FROM items WHERE workspace_id = :workspace").get() as { n: number }).n;
const files = (dir = process.env.STASH_STORE_MEDIA!): string[] => !existsSync(dir) ? [] : readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
const url = (path = "a.png") => `http://img.test/${++n}/${path}`;
const settle = <T,>(p: Promise<T>) => p.catch((e: unknown) => ({ thrown: String(e) }));
const within = <T,>(p: Promise<T>, ms = 3000) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`timeout ${ms}ms`)), ms))]);

describe("assistant saves route & saveImageUrl", () => {
  it("enforces route switch/board/public rules, saves unreviewed item, deduplicates, and handles claims/encoding", async () => {
    const post = (token: string, body: unknown) => savesRoute.POST(new Request(base + "/api/assistant/saves", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
    const { token } = cred(), before = hits.length, off = await post(token, { url: "http://img.test/a.png" });
    expect([off.status, (await off.json()).error, hits.length]).toEqual([503, "saving by address is not switched on", before]);
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const badBoard = await post(token, { url: "http://img.test/a.png", boardId: "bd_nope" }), local = await post(token, { url: "http://127.0.0.1:5590/" });
    expect([badBoard.status, (await badBoard.json()).error.includes("list_boards"), local.status, (await local.json()).error, (await post(token, { url: "http://img.test/a.png", path: "/etc/passwd" })).status]).toEqual([404, true, 422, "the address is not public", 400]);

    const { credential } = cred(), board = store().createBoard({ title: "Inbox" }), u = url();
    const first = await saveImageUrl(store(), credential, { url: u, boardId: board.id, title: "One" }, on);
    expect(first.status).toBe(201);
    const id = (first.body as { id: string }).id;
    expect(first.body).toEqual({ id, href: `/i/${encodeURIComponent(id)}`, boardId: board.id, duplicate: false });
    expect(store().getItem(id)).toMatchObject({ provenance: { source: "assistant", sourceMeta: { method: "mcp", tokenId: credential.id } }, rights: { basis: "unreviewed" } });
    expect([store().boardsOfItem(id).includes(board.id), credentialBytesToday(store(), credential.id)]).toEqual([true, png(3, 2).byteLength]);
    const c0 = itemCount(), h0 = hits.length;
    expect(await settle(saveImageUrl(store(), credential, { url: u + "#frag", boardId: board.id }, on))).toEqual({ status: 200, body: { id, href: `/i/${encodeURIComponent(id)}`, boardId: board.id, duplicate: true } });
    expect([hits.length, itemCount(), assistantUsageToday(store(), credential.id).saves]).toEqual([h0, c0, 1]);

    const uConc = url(); let open!: () => void; gate = new Promise((r) => (open = r));
    const a = settle(saveImageUrl(store(), credential, { url: uConc }, on)), b = settle(saveImageUrl(store(), credential, { url: uConc }, on));
    try { expect(await within(b)).toEqual({ status: 409, body: { error: "this save is in progress" } }); } finally { open(); gate = null; }
    expect(await within(a)).toMatchObject({ status: 201 });
    expect(await settle(saveImageUrl(store(), credential, { url: uConc }, on))).toMatchObject({ status: 200, body: { duplicate: true } });

    const uYoung = url(), uOld = url(), u25h = url();
    claimAssistantSave(store(), credential.id, saveKey(credential.id, uYoung, undefined)!, new Date(Date.now() - 60_000));
    claimAssistantSave(store(), credential.id, saveKey(credential.id, uOld, undefined)!, new Date(Date.now() - 3 * 60_000));
    expect([(await saveImageUrl(store(), credential, { url: uYoung }, on)).status, (await saveImageUrl(store(), credential, { url: uOld }, on)).status]).toEqual([409, 201]);
    const r25 = await saveImageUrl(store(), credential, { url: u25h }, { ...on, now: () => new Date(Date.now() - 25 * 3_600_000) }), rNow = await saveImageUrl(store(), credential, { url: u25h }, on);
    expect([rNow.status, (rNow.body as { id: string }).id !== (r25.body as { id: string }).id]).toEqual([201, true]);
    for (const name of ["100%25off%.png", "a%zz.png"]) {
      const r = await settle(saveImageUrl(store(), credential, { url: url(name) }, on));
      expect(r).toMatchObject({ status: 201 });
      expect(store().getItem((r as { body: { id: string } }).body.id)!.title).toBe(`img.test · ${name}`);
    }
  });

  it("cleans up on fetch failure, revoke during fetch, daily cap, deadline, and thrown reserve/refund/clock", async () => {
    const cleanCheck = async (fn: (c: ReturnType<typeof cred>["credential"], u: string) => Promise<unknown>, expected: unknown, u = url()) => {
      const { credential } = cred(), c0 = itemCount(), f0 = files().length;
      expect(await fn(credential, u)).toEqual(expected);
      expect([itemCount(), files().length, assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!), credentialBytesToday(store(), credential.id)]).toEqual([c0, f0, false, 0]);
    };
    await cleanCheck((c, u) => saveImageUrl(store(), c, { url: u }, on), { status: 502, body: { error: "the server answered 404, not 200" } }, url("missing.png").replace(/\/\d+\/missing/, "/missing"));
    await cleanCheck((c, u) => saveImageUrl(store(), c, { url: u }, { switchedOn: true, fetch: fetchDeps({ resolve: async (h) => { revokeCredential(store(), c.id); return h === "img.test" ? [{ address: "::1", family: 6 }] : []; } }) }), { status: 401, body: { error: "This connection is no longer valid." } });
    await cleanCheck((c, u) => settle(saveImageUrl(store(), c, { url: u }, { ...on, bytes: { reserve: reserveCredentialBytes, release: (st, id, n, at) => { if (n !== 25 * 1024 * 1024) throw new Error("refund failed"); releaseCredentialBytes(st, id, n, at); } } })), { thrown: "Error: refund failed" });

    const { credential: good } = cred(), refunds: number[] = [];
    expect((await saveImageUrl(store(), good, { url: url() }, { ...on, bytes: { reserve: reserveCredentialBytes, release: (st, id, n, at) => { refunds.push(n); releaseCredentialBytes(st, id, n, at); } } })).status).toBe(201);
    expect(refunds).toEqual([25 * 1024 * 1024 - png(3, 2).byteLength]);
    const { credential: capC } = cred(), h0 = hits.length;
    for (let i = 0; i < 200; i++) countAssistantSave(store(), capC.id, 200);
    const rCap = await saveImageUrl(store(), capC, { url: url() }, on);
    expect([rCap.status, (rCap.body as { error: string }).error, Date.parse((rCap.body as { resetAt: string }).resetAt) > Date.now(), hits.length]).toEqual([429, "limit reached: 200 saves a day", true, h0]);

    const clock = (bad: number, wrong: () => Date) => { let k = 0; return () => (++k === bad ? wrong() : new Date()); };
    const slotCheck = async (depsOf: () => Parameters<typeof saveImageUrl>[3], expected: unknown) => {
      const { credential } = cred(), [u1, u2] = [url(), url()];
      for (const u of [u1, u2]) {
        expect(await within(settle(saveImageUrl(store(), credential, { url: u }, depsOf())))).toEqual(expected);
        expect(assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!)).toBe(false);
      }
      expect(await saveImageUrl(store(), credential, { url: url() }, on)).toMatchObject({ status: 201 });
      expect(await saveImageUrl(store(), credential, { url: u1 }, on)).toMatchObject({ status: 201 });
    };
    await slotCheck(() => ({ ...on, bytes: { reserve: () => { throw new Error("database busy"); }, release: releaseCredentialBytes } }), { thrown: "Error: database busy" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await slotCheck(() => ({ ...on, bytes: { reserve: reserveCredentialBytes, release: () => { throw new Error("refund failed"); } } }), { thrown: "Error: refund failed" });
      expect(warn).toHaveBeenCalledWith("assistant save: cleanup step failed", { step: "give back the reservation", detail: "refund failed" });
    } finally { warn.mockRestore(); }
    await slotCheck(() => ({ ...on, now: clock(2, () => new Date(Number.NaN)) }), { thrown: "RangeError: Invalid time value" });
    await slotCheck(() => ({ ...on, now: clock(3, () => { throw new Error("clock failed"); }) }), { thrown: "Error: clock failed" });
    let open!: () => void; gate = new Promise((r) => (open = r));
    try {
      const { credential } = cred();
      for (let i = 0; i < 2; i++) expect(await within(saveImageUrl(store(), credential, { url: url() }, { switchedOn: true, fetch: { ...fetchDeps(), deadlineMs: 300 } }))).toEqual({ status: 504, body: { error: "timed out after 15 seconds" } });
      open(); gate = null;
      expect(await saveImageUrl(store(), credential, { url: url() }, on)).toMatchObject({ status: 201 });
    } finally { open(); gate = null; }
  });
});
