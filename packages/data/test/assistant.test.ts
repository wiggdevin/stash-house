import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";
import { fixtureStore } from "./fixture-store";

const dir = mkdtempSync(join(tmpdir(), "stash-assistant-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const {
  ASSISTANT_CLAIM_STALE_MS, ASSISTANT_REPLAY_MS, CREDENTIAL_MAX_AGE_MS, CREDENTIAL_TTL_MS,
  assistantClaimExists, assistantUsageToday, buildUserItem, claimAssistantSave, completeAssistantClaim,
  countAssistantCall, countAssistantSave, createCredential, credentialBytesToday, hashCredentialToken,
  listCredentials, releaseAssistantClaim, releaseCredentialBytes, reserveCredentialBytes, revokeCredential,
  touchCredential, verifyCredential,
} = await import("../src/index");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000, t0 = new Date("2026-12-15T00:00:00.000Z");
const at = (ms: number) => new Date(t0.getTime() + ms), atDays = (d: number) => at(d * DAY);
// The lazily created credential tables; the assistant ledger (assistant_quota, assistant_boards) ships with every fresh store.
const tables = (s: { db: { prepare(q: string): { all(): unknown[] } } }) =>
  (s.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'assistant_%' AND name NOT IN ('assistant_quota','assistant_boards') ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe("credentials & assistant tables", () => {
  it("hashes tokens without storing plaintext, enforces prefixes/kinds, expiry, 90d cap, malformed rows, and daily byte quota", () => {
    const sub = join(dir, "cred"); mkdirSync(sub, { recursive: true });
    const store = fixtureStore(join(sub, "store.sqlite"));
    const ext = createCredential(store, { kind: "extension", name: "Chrome", browser: "chrome", scopes: ["save", "boards:read"] }, t0);
    const asst = createCredential(store, { kind: "assistant", name: "claude", scopes: ["library:read"] }, t0);
    expect([/^shx_[A-Za-z0-9_-]{43}$/.test(ext.token), /^shm_[A-Za-z0-9_-]{43}$/.test(asst.token), (store.db.prepare("SELECT hash FROM credentials WHERE id=?").get(ext.credential.id) as { hash: string }).hash])
      .toEqual([true, true, hashCredentialToken(ext.token)]);
    expect(ext.credential).toMatchObject({ kind: "extension", name: "Chrome", browser: "chrome", scopes: ["save", "boards:read"], lastUsedAt: null, revokedAt: null, expiresAt: new Date(t0.getTime() + CREDENTIAL_TTL_MS).toISOString() });
    for (const f of readdirSync(sub).filter((n) => n.startsWith("store.sqlite"))) expect(readFileSync(join(sub, f)).includes(Buffer.from(ext.token))).toBe(false);

    expect([verifyCredential(store, ext.token, "extension", atDays(1))?.id, verifyCredential(store, asst.token, "assistant", atDays(1))?.id, verifyCredential(store, ext.token, "assistant", t0), verifyCredential(store, asst.token, "extension", t0), verifyCredential(store, ext.token + "x", "extension", t0), verifyCredential(store, "", "extension", t0), verifyCredential(store, "sha_" + asst.token.slice(4), "assistant", t0)])
      .toEqual([ext.credential.id, asst.credential.id, null, null, null, null, null]);

    store.db.prepare("UPDATE credentials SET kind='extension' WHERE id=?").run(asst.credential.id);
    expect(verifyCredential(store, asst.token, "assistant", t0)).toBeNull();
    store.db.prepare("UPDATE credentials SET kind='assistant' WHERE id=?").run(asst.credential.id);

    expect(() => createCredential(store, { kind: "extension", name: "c", scopes: ["Not A Scope"] }, t0)).toThrow(/scopes/);
    const newer = createCredential(store, { kind: "extension", name: "new", scopes: ["save"] }, atDays(1)).credential;
    const bad = createCredential(store, { kind: "extension", name: "bad", scopes: [] }, atDays(2)).credential;
    store.db.prepare("UPDATE credentials SET scopes_json='nope' WHERE id=?").run(bad.id);
    const list = listCredentials(store, "extension");
    expect([list.map((c) => c.id), JSON.stringify(list).includes("hash")]).toEqual([[newer.id, ext.credential.id], false]);
    store.db.prepare("UPDATE credentials SET scopes_json='{\"admin\":true}' WHERE id=?").run(ext.credential.id);
    expect([verifyCredential(store, ext.token, "extension", t0), touchCredential(store, ext.credential.id, t0)]).toEqual([null, null]);
    store.db.prepare("UPDATE credentials SET scopes_json='[\"save\"]', expires_at='never' WHERE id=?").run(ext.credential.id);
    expect([verifyCredential(store, ext.token, "extension", t0), touchCredential(store, ext.credential.id, t0)]).toEqual([null, null]);

    expect([revokeCredential(store, newer.id, atDays(2)), revokeCredential(store, newer.id, atDays(3)), revokeCredential(store, "cr_missing", atDays(2)), verifyCredential(store, ext.token, "extension", atDays(2)), touchCredential(store, newer.id, atDays(2)), (store.db.prepare("SELECT revoked_at FROM credentials WHERE id=?").get(newer.id) as { revoked_at: string }).revoked_at])
      .toEqual([true, true, false, null, null, atDays(2).toISOString()]);

    for (const kind of ["extension", "assistant"] as const) {
      const c = createCredential(store, { kind, name: "ttl", scopes: [] }, t0);
      expect([verifyCredential(store, c.token, kind, atDays(30)), touchCredential(store, c.credential.id, atDays(29))?.expiresAt]).toEqual([null, atDays(59).toISOString()]);
      touchCredential(store, c.credential.id, atDays(58));
      expect([touchCredential(store, c.credential.id, atDays(80))?.expiresAt, verifyCredential(store, c.token, kind, atDays(89)) !== null, verifyCredential(store, c.token, kind, atDays(90))])
        .toEqual([new Date(t0.getTime() + CREDENTIAL_MAX_AGE_MS).toISOString(), true, null]);
    }

    const q = createCredential(store, { kind: "extension", name: "q", scopes: ["save"] }, t0).credential;
    expect([credentialBytesToday(store, q.id, t0), reserveCredentialBytes(store, q.id, 60, 100, t0), reserveCredentialBytes(store, q.id, 41, 100, t0), reserveCredentialBytes(store, q.id, 40, 100, t0), credentialBytesToday(store, q.id, t0), credentialBytesToday(store, q.id, atDays(1)), reserveCredentialBytes(store, q.id, 50, 100, atDays(1))])
      .toEqual([0, true, false, true, 100, 0, true]);
    releaseCredentialBytes(store, q.id, 30, t0);
    expect([credentialBytesToday(store, q.id, t0), credentialBytesToday(store, q.id, atDays(1))]).toEqual([70, 50]);
    releaseCredentialBytes(store, q.id, 999, t0);
    expect(credentialBytesToday(store, q.id, t0)).toBe(0);
    store.close();
  });

  it("lazily creates assistant tables, enforces UTC-day caps, stays readable by old extension-only reader, and handles claims", () => {
    const path = join(dir, "older.sqlite"), first = fixtureStore(path);
    expect(tables(first)).toEqual([]);
    const ext = createCredential(first, { kind: "extension", name: "saver", scopes: ["save"] }, t0);
    const asst = createCredential(first, { kind: "assistant", name: "claude", scopes: ["library:read"] }, t0);
    first.close();

    const s = fixtureStore(path);
    expect([tables(s), countAssistantCall(s, asst.credential.id, 3, t0), countAssistantCall(s, asst.credential.id, 3, t0), countAssistantCall(s, asst.credential.id, 3, t0), countAssistantCall(s, asst.credential.id, 3, t0), countAssistantSave(s, asst.credential.id, 1, t0), countAssistantSave(s, asst.credential.id, 1, t0)])
      .toEqual([[], true, true, true, false, true, false]);
    expect([tables(s), assistantUsageToday(s, asst.credential.id, t0), countAssistantCall(s, asst.credential.id, 3, atDays(1)), assistantUsageToday(s, asst.credential.id, atDays(1))])
      .toEqual([["assistant_save_claims", "assistant_usage"], { calls: 3, saves: 1 }, true, { calls: 1, saves: 0 }]);
    s.close();

    const old = fixtureStore(path);
    const oldParse = (r: Record<string, unknown>) => { try { const sc = JSON.parse(r.scopes_json as string); return typeof r.id === "string" && r.kind === "extension" && typeof r.name === "string" && Array.isArray(sc) ? { id: r.id, kind: r.kind } : null; } catch { return null; } };
    const oldVerify = (tok: string) => { if (!tok.startsWith("shx_")) return null; const r = old.prepare("SELECT * FROM credentials WHERE workspace_id=:workspace AND user_id=:actor AND hash=?").get(hashCredentialToken(tok)) as Record<string, unknown> | undefined; return r ? oldParse(r) : null; };
    expect([oldVerify(asst.token), oldVerify("shx_" + asst.token.slice(4)), oldVerify(ext.token), (old.prepare("SELECT * FROM credentials WHERE workspace_id=:workspace AND user_id=:actor").all() as Record<string, unknown>[]).map(oldParse).filter(Boolean), assistantUsageToday(old, asst.credential.id, t0)])
      .toEqual([null, null, { id: ext.credential.id, kind: "extension" }, [{ id: ext.credential.id, kind: "extension" }], { calls: 3, saves: 1 }]);
    old.close();

    const store = fixtureStore(":memory:"), id = createCredential(store, { kind: "assistant", name: "c", scopes: [] }, t0).credential.id;
    const c1 = claimAssistantSave(store, id, "k", t0);
    expect([c1.state, claimAssistantSave(store, id, "k", at(1000)).state]).toEqual(["claimed", "busy"]);
    const taken = claimAssistantSave(store, id, "k", at(ASSISTANT_CLAIM_STALE_MS));
    const saved = store.putItem(buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.image), { now: t0.toISOString() }));
    if (c1.state !== "claimed" || taken.state !== "claimed") throw new Error("unreachable");
    expect([completeAssistantClaim(store, id, "k", c1.claimId, saved.id, at(ASSISTANT_CLAIM_STALE_MS)), completeAssistantClaim(store, id, "k", taken.claimId, saved.id, at(ASSISTANT_CLAIM_STALE_MS)), claimAssistantSave(store, id, "k", at(ASSISTANT_CLAIM_STALE_MS + 1000)), claimAssistantSave(store, id, "k", at(ASSISTANT_CLAIM_STALE_MS + ASSISTANT_REPLAY_MS)).state])
      .toEqual([false, true, { state: "done", itemId: saved.id }, "claimed"]);

    const gone = claimAssistantSave(store, id, "gone", t0), rel = claimAssistantSave(store, id, "rel", t0);
    if (gone.state !== "claimed" || rel.state !== "claimed") throw new Error("unreachable");
    expect([completeAssistantClaim(store, id, "gone", gone.claimId, "it_missing", t0), claimAssistantSave(store, id, "gone", at(1000)).state]).toEqual([true, "claimed"]);
    releaseAssistantClaim(store, id, "rel", "someone-else"); expect(assistantClaimExists(store, id, "rel")).toBe(true);
    releaseAssistantClaim(store, id, "rel", rel.claimId); expect(assistantClaimExists(store, id, "rel")).toBe(false);

    claimAssistantSave(store, id, "k2", t0); countAssistantCall(store, id, 5, t0); revokeCredential(store, id, t0);
    expect(assistantClaimExists(store, id, "k2")).toBe(true);
    store.db.prepare("DELETE FROM credentials WHERE id=?").run(id);
    expect([assistantClaimExists(store, id, "k2"), assistantUsageToday(store, id, t0)]).toEqual([false, { calls: 0, saves: 0 }]);
    store.close();
  });
});
