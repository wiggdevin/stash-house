// @vitest-environment node
/**
 * Spec 3A1: save one image by its address. The fetch goes to a local fixture server through the injectable resolver
 * and address check (no public internet). The route tests cover the switch and the board check; the rest calls
 * saveImageUrl with fixture fetch deps.
 */
import { readdirSync, statSync, existsSync } from "node:fs";
import { join } from "node:path";
import type http from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureScope } from "../fixture-store";
import { httpServer, listen, png } from "./fixtures";

const { getStore, createCredential, revokeCredential, credentialBytesToday, claimAssistantSave, countAssistantSave, assistantClaimExists, assistantUsageToday, reserveCredentialBytes, releaseCredentialBytes } = await import("@stash/data");
const { saveImageUrl, saveKey } = await import("@/assistant-server/saves");
const { isBlockedAddress } = await import("@/assistant-server/fetch-image");
const guard = await import("@/assistant-server/guard");
const savesRoute = await import("@/app/api/assistant/saves/route");

const base = "http://127.0.0.1:5590";
let port = 0;
let server: http.Server;
let gate: Promise<void> | null = null;
const hits: string[] = [];

beforeAll(async () => {
  server = httpServer(async (req, res) => {
    hits.push(req.url ?? "");
    if (gate) await gate;
    if (req.url?.startsWith("/missing")) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png(3, 2));
  });
  port = await listen(server);
});
afterAll(() => server.close());

const fetchDeps = (over: { resolve?: (h: string) => Promise<{ address: string; family: 4 | 6 }[]> } = {}) => ({
  resolve: over.resolve ?? (async (h: string) => (h === "img.test" ? [{ address: "::1", family: 6 as const }] : [])),
  isBlocked: (ip: string) => (ip === "::1" ? false : isBlockedAddress(ip)),
  connectPort: () => port,
});
const store = () => getStore(fixtureScope());
const cred = () => createCredential(store(), { kind: "assistant", name: "Test client", scopes: ["library:read", "boards:read", "saves:create"] });
const on = { switchedOn: true, fetch: fetchDeps() };
const itemCount = () => (store().prepare("SELECT count(*) AS n FROM items WHERE workspace_id = :workspace").get() as { n: number }).n;
function files(dir = process.env.STASH_STORE_MEDIA!): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : [join(dir, f)]));
}
let n = 0;
const url = (path = "a.png") => `http://img.test/${++n}/${path}`;
/** A thrown save as a value, so a broken guard fails on an assertion (with a diff), not on the throw. */
const settle = <T,>(p: Promise<T>) => p.catch((e: unknown) => ({ thrown: String(e) }));
/** Fails the test instead of hanging it when `p` does not settle within `ms`. */
const within = <T,>(p: Promise<T>, ms = 3000) =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`did not settle within ${ms} ms`)), ms))]);

beforeEach(() => {
  vi.stubEnv("STASH_AUTH_MODE", "open");
  guard.resetAssistantRateForTests();
  gate = null;
});
afterEach(() => vi.unstubAllEnvs());

describe("the route", () => {
  const post = (token: string, body: unknown) =>
    savesRoute.POST(new Request(base + "/api/assistant/saves", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  it("switched off → 503 with the reason; nothing is fetched", async () => {
    const { token } = cred();
    const before = hits.length;
    const res = await post(token, { url: "http://img.test/a.png" });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe("saving by address is not switched on");
    expect(hits.length).toBe(before);
  });
  it("switched on: an unknown board → 404 pointing to list_boards; a loopback address → 422 with the address message", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const { token } = cred();
    const res = await post(token, { url: "http://img.test/a.png", boardId: "bd_nope" });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toContain("list_boards");
    const local = await post(token, { url: "http://127.0.0.1:5590/" });
    expect(local.status).toBe(422);
    expect((await local.json()).error).toBe("the address is not public");
  });
  it("a body with an unknown field → 400", async () => {
    vi.stubEnv("STASH_ASSISTANT_SAVE_URL", "1");
    const { token } = cred();
    expect((await post(token, { url: "http://img.test/a.png", boardId: undefined, path: "/etc/passwd" })).status).toBe(400);
  });
});

describe("saveImageUrl", () => {
  it("saves to a user board as an unreviewed user item; a repeat within 24 h returns the first (duplicate)", async () => {
    const { credential } = cred();
    const board = store().createBoard({ title: "Inbox" });
    const u = url();
    const first = await saveImageUrl(store(), credential, { url: u, boardId: board.id, title: "One" }, on);
    expect(first.status).toBe(201);
    const id = (first.body as { id: string }).id;
    expect(first.body).toEqual({ id, href: `/i/${encodeURIComponent(id)}`, boardId: board.id, duplicate: false });
    const item = store().getItem(id)!;
    expect(item.provenance.source).toBe("assistant");
    expect(item.provenance.sourceMeta).toMatchObject({ method: "mcp", tokenId: credential.id });
    expect(item.rights.basis).toBe("unreviewed");
    expect(store().boardsOfItem(id)).toContain(board.id);
    const count = itemCount();
    const fetched = hits.length;
    // The repeat must be answered from the finished claim: nothing fetched, same id, duplicate true, no new item.
    const again = await settle(saveImageUrl(store(), credential, { url: u + "#frag", boardId: board.id }, on));
    expect(again).toEqual({ status: 200, body: { id, href: `/i/${encodeURIComponent(id)}`, boardId: board.id, duplicate: true } });
    expect(hits.length).toBe(fetched);
    expect(itemCount()).toBe(count);
    expect(assistantUsageToday(store(), credential.id).saves).toBe(1);
  });
  it("two simultaneous identical saves make one item (the second is told it is in progress)", async () => {
    const { credential } = cred();
    const u = url();
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const count = itemCount();
    const a = settle(saveImageUrl(store(), credential, { url: u }, on));
    const b = settle(saveImageUrl(store(), credential, { url: u }, on));
    try {
      expect(await within(b)).toEqual({ status: 409, body: { error: "this save is in progress" } });
    } finally {
      open();
    }
    expect(await within(a)).toMatchObject({ status: 201 });
    expect(itemCount()).toBe(count + 1);
    expect(await settle(saveImageUrl(store(), credential, { url: u }, on))).toMatchObject({ status: 200, body: { duplicate: true } });
  });
  it("a failed fetch leaves no item, no file, no claim and zero net reservation", async () => {
    const { credential } = cred();
    const u = url("missing.png").replace(/\/\d+\/missing/, "/missing");
    const count = itemCount();
    const fileCount = files().length;
    const res = await saveImageUrl(store(), credential, { url: u }, on);
    expect(res).toEqual({ status: 502, body: { error: "the server answered 404, not 200" } });
    expect(itemCount()).toBe(count);
    expect(files().length).toBe(fileCount);
    expect(assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!)).toBe(false);
    expect(credentialBytesToday(store(), credential.id)).toBe(0);
  });
  it("a successful save keeps only its real size against the day", async () => {
    const { credential } = cred();
    await saveImageUrl(store(), credential, { url: url() }, on);
    expect(credentialBytesToday(store(), credential.id)).toBe(png(3, 2).byteLength);
  });
  it("a revoke during the fetch refuses at commit (401) and leaves nothing behind", async () => {
    const { credential } = cred();
    const u = url();
    const count = itemCount();
    const fileCount = files().length;
    const deps = fetchDeps({
      resolve: async (h) => {
        revokeCredential(store(), credential.id);
        return h === "img.test" ? [{ address: "::1", family: 6 }] : [];
      },
    });
    const res = await saveImageUrl(store(), credential, { url: u }, { switchedOn: true, fetch: deps });
    expect(res).toEqual({ status: 401, body: { error: "This connection is no longer valid." } });
    expect(itemCount()).toBe(count);
    expect(files().length).toBe(fileCount);
    expect(assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!)).toBe(false);
    expect(credentialBytesToday(store(), credential.id)).toBe(0);
  });
  it("the 201st save in a day → 429 with the reset time, before any fetch", async () => {
    const { credential } = cred();
    for (let i = 0; i < 200; i++) countAssistantSave(store(), credential.id, 200);
    const before = hits.length;
    const res = await saveImageUrl(store(), credential, { url: url() }, on);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: "limit reached: 200 saves a day" });
    expect(Date.parse((res.body as { resetAt: string }).resetAt)).toBeGreaterThan(Date.now());
    expect(hits.length).toBe(before);
  });
  it("an unfinished claim younger than 2 minutes → 409; an older one is taken over", async () => {
    const { credential } = cred();
    const u = url();
    const key = saveKey(credential.id, u, undefined)!;
    claimAssistantSave(store(), credential.id, key, new Date(Date.now() - 60_000));
    expect((await saveImageUrl(store(), credential, { url: u }, on)).status).toBe(409);
    const u2 = url();
    claimAssistantSave(store(), credential.id, saveKey(credential.id, u2, undefined)!, new Date(Date.now() - 3 * 60_000));
    expect((await saveImageUrl(store(), credential, { url: u2 }, on)).status).toBe(201);
  });
  it("a finished claim older than 24 h is a new save", async () => {
    const { credential } = cred();
    const u = url();
    const t0 = new Date(Date.now() - 25 * 3_600_000);
    const first = await saveImageUrl(store(), credential, { url: u }, { ...on, now: () => t0 });
    const later = await saveImageUrl(store(), credential, { url: u }, on);
    expect(later.status).toBe(201);
    expect((later.body as { id: string }).id).not.toBe((first.body as { id: string }).id);
  });
  it("the unused bytes go back inside the commit: a refund that throws there leaves no item, no file and no finished claim", async () => {
    const { credential } = cred();
    const u = url();
    const count = itemCount();
    const fileCount = files().length;
    const release: typeof releaseCredentialBytes = (st, id, n, at) => {
      if (n !== 25 * 1024 * 1024) throw new Error("refund failed");
      releaseCredentialBytes(st, id, n, at);
    };
    const res = await settle(saveImageUrl(store(), credential, { url: u }, { ...on, bytes: { reserve: reserveCredentialBytes, release } }));
    expect(res).toEqual({ thrown: "Error: refund failed" });
    expect(itemCount()).toBe(count);
    expect(files().length).toBe(fileCount);
    expect(assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!)).toBe(false);
    expect(credentialBytesToday(store(), credential.id)).toBe(0);
  });
  it("a good commit keeps the item, its file and the finished claim, and has already refunded the unused bytes", async () => {
    const { credential } = cred();
    const u = url();
    const count = itemCount();
    const fileCount = files().length;
    const refunds: number[] = [];
    const release: typeof releaseCredentialBytes = (st, id, n, at) => {
      refunds.push(n);
      releaseCredentialBytes(st, id, n, at);
    };
    const res = await saveImageUrl(store(), credential, { url: u }, { ...on, bytes: { reserve: reserveCredentialBytes, release } });
    expect(res.status).toBe(201);
    expect(refunds).toEqual([25 * 1024 * 1024 - png(3, 2).byteLength]);
    expect(itemCount()).toBe(count + 1);
    expect(files().length).toBe(fileCount + 1);
    expect(await settle(saveImageUrl(store(), credential, { url: u }, on))).toMatchObject({ status: 200, body: { duplicate: true } });
  });
  it("a reservation that throws gives the fetch slot back and releases the claim", async () => {
    const { credential } = cred();
    const reserve: typeof reserveCredentialBytes = () => {
      throw new Error("database busy");
    };
    // Two throws: a leak would hold both of the token's two fetch slots.
    const [u1, u2] = [url(), url()];
    for (const u of [u1, u2]) expect(await settle(saveImageUrl(store(), credential, { url: u }, { ...on, bytes: { reserve, release: releaseCredentialBytes } }))).toEqual({ thrown: "Error: database busy" });
    // A new address: refused with "too many saves at once" if the slots leaked.
    expect(await saveImageUrl(store(), credential, { url: url() }, on)).toMatchObject({ status: 201 });
    // A failed address again: refused with 409 if its claim was left open.
    expect(await saveImageUrl(store(), credential, { url: u1 }, on)).toMatchObject({ status: 201 });
  });
  it("a refund that throws in the commit and again in the cleanup still deletes the file, releases the claim and frees the slot", async () => {
    const { credential } = cred();
    const count = itemCount();
    const fileCount = files().length;
    const release: typeof releaseCredentialBytes = () => {
      throw new Error("refund failed");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Two failures: a leak would hold both of the token's two fetch slots.
    const [u1, u2] = [url(), url()];
    try {
      for (const u of [u1, u2]) {
        expect(await settle(saveImageUrl(store(), credential, { url: u }, { ...on, bytes: { reserve: reserveCredentialBytes, release } }))).toEqual({ thrown: "Error: refund failed" });
        expect(assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!)).toBe(false);
      }
      expect(warn).toHaveBeenCalledWith("assistant save: cleanup step failed", { step: "give back the reservation", detail: "refund failed" });
    } finally {
      warn.mockRestore();
    }
    expect(itemCount()).toBe(count);
    expect(files().length).toBe(fileCount);
    // A new address: refused with "too many saves at once" if the slots leaked.
    expect(await saveImageUrl(store(), credential, { url: url() }, on)).toMatchObject({ status: 201 });
    // A failed address again, with a working counter: refused with 409 if its claim was left open.
    expect(await saveImageUrl(store(), credential, { url: u1 }, on)).toMatchObject({ status: 201 });
  });
  // A clock whose call number `bad` goes wrong; the calls are: claim, usage day, reservation, commit.
  const clock = (bad: number, wrong: () => Date) => {
    let calls = 0;
    return () => (++calls === bad ? wrong() : new Date());
  };
  it("a usage read that throws after the claim releases the claim", async () => {
    const { credential } = cred();
    const u = url();
    // An invalid date makes the day lookup in the usage read throw.
    const res = await settle(saveImageUrl(store(), credential, { url: u }, { ...on, now: clock(2, () => new Date(Number.NaN)) }));
    expect(res).toEqual({ thrown: "RangeError: Invalid time value" });
    expect(assistantClaimExists(store(), credential.id, saveKey(credential.id, u, undefined)!)).toBe(false);
    expect(await saveImageUrl(store(), credential, { url: u }, on)).toMatchObject({ status: 201 });
  });
  it("a clock that throws after the fetch slot is taken gives the slot back and releases the claim", async () => {
    const { credential } = cred();
    const broken = () => {
      throw new Error("clock failed");
    };
    // Two throws: a leak would hold both of the token's two fetch slots.
    const [u1, u2] = [url(), url()];
    for (const u of [u1, u2]) expect(await settle(saveImageUrl(store(), credential, { url: u }, { ...on, now: clock(3, broken) }))).toEqual({ thrown: "Error: clock failed" });
    expect(await saveImageUrl(store(), credential, { url: url() }, on)).toMatchObject({ status: 201 });
    expect(await saveImageUrl(store(), credential, { url: u1 }, on)).toMatchObject({ status: 201 });
  });
  it("a file name with a literal % and no title still saves, with the undecoded name in the title", async () => {
    const { credential } = cred();
    for (const name of ["100%25off%.png", "a%zz.png"]) {
      const res = await settle(saveImageUrl(store(), credential, { url: url(name) }, on));
      expect(res).toMatchObject({ status: 201 });
      expect(store().getItem((res as { body: { id: string } }).body.id)!.title).toBe(`img.test · ${name}`);
    }
  });
  it("a fetch past its deadline is refused with 504 and frees its fetch slot", async () => {
    const { credential } = cred();
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const late = { switchedOn: true, fetch: { ...fetchDeps(), deadlineMs: 300 } };
    try {
      // Two timed-out saves: with a leak, the token's two slots would both be gone.
      for (let i = 0; i < 2; i++) expect(await within(saveImageUrl(store(), credential, { url: url() }, late))).toEqual({ status: 504, body: { error: "timed out after 15 seconds" } });
    } finally {
      open();
      gate = null;
    }
    expect(await saveImageUrl(store(), credential, { url: url() }, on)).toMatchObject({ status: 201 });
  });
});
