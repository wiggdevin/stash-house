import { fixtureStore } from "./fixture-store";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CreateItemInputSchema } from "@stash/schema";
import { CREATE_INPUTS } from "@stash/schema/fixtures";

const dir = mkdtempSync(join(tmpdir(), "stash-assistant-"));
process.env.STASH_STORE_MEDIA = join(dir, "store");
const {
  ASSISTANT_CLAIM_STALE_MS, ASSISTANT_REPLAY_MS, CREDENTIAL_MAX_AGE_MS, Store, assistantClaimExists, assistantUsageToday, buildUserItem,
  claimAssistantSave, completeAssistantClaim, countAssistantCall, countAssistantSave, createCredential, releaseAssistantClaim, revokeCredential,
  hashCredentialToken, touchCredential, verifyCredential,
} = await import("../src/index");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-12-15T00:00:00.000Z");
const at = (ms: number) => new Date(t0.getTime() + ms);
const SHAPE = (prefix: string) => new RegExp(`^${prefix}[A-Za-z0-9_-]{43}$`);
const tables = (store: { db: { prepare(s: string): { all(): unknown[] } } }) =>
  (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'assistant_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

describe("credential kinds (Spec 3A D3)", () => {
  it("gives each kind its own prefix and never verifies a token as the other kind", () => {
    const store = fixtureStore(":memory:");
    const ext = createCredential(store, { kind: "extension", name: "saver", scopes: ["save"] }, t0);
    const asst = createCredential(store, { kind: "assistant", name: "claude", scopes: ["library:read"] }, t0);
    expect(ext.token).toMatch(SHAPE("shx_"));
    expect(asst.token).toMatch(SHAPE("shm_"));
    expect(verifyCredential(store, ext.token, "extension", t0)?.kind).toBe("extension");
    expect(verifyCredential(store, asst.token, "assistant", t0)?.kind).toBe("assistant");
    // A row whose kind does not match its token's prefix never verifies.
    store.db.prepare("UPDATE credentials SET kind = 'extension' WHERE id = ?").run(asst.credential.id);
    expect(verifyCredential(store, asst.token, "assistant", t0)).toBeNull();
    store.db.prepare("UPDATE credentials SET kind = 'assistant' WHERE id = ?").run(ext.credential.id);
    expect(verifyCredential(store, ext.token, "extension", t0)).toBeNull();
    expect(verifyCredential(store, "sha_" + asst.token.slice(4), "assistant", t0)).toBeNull();
    store.close();
  });

  it("takes the expected kind from the caller: a live token of the other kind is null, both ways", () => {
    const store = fixtureStore(":memory:");
    const ext = createCredential(store, { kind: "extension", name: "saver", scopes: ["save"] }, t0);
    const asst = createCredential(store, { kind: "assistant", name: "claude", scopes: ["library:read"] }, t0);
    expect(verifyCredential(store, asst.token, "extension", t0)).toBeNull();
    expect(verifyCredential(store, ext.token, "assistant", t0)).toBeNull();
    expect(verifyCredential(store, asst.token, "assistant", t0)?.id).toBe(asst.credential.id);
    expect(verifyCredential(store, ext.token, "extension", t0)?.id).toBe(ext.credential.id);
    store.close();
  });

  it("keeps the 90-day cap for assistant tokens renewed every day", () => {
    const store = fixtureStore(":memory:");
    const { credential, token } = createCredential(store, { kind: "assistant", name: "c", scopes: [] }, t0);
    let last = null as null | { expiresAt: string };
    for (let d = 1; d < 90; d += 1) last = touchCredential(store, credential.id, at(d * DAY));
    expect(last?.expiresAt).toBe(new Date(t0.getTime() + CREDENTIAL_MAX_AGE_MS).toISOString());
    expect(verifyCredential(store, token, "assistant", at(90 * DAY))).toBeNull();
    store.close();
  });
});

describe("assistant tables", () => {
  it("are created on a database made before they existed, and survive a reopen", () => {
    const path = join(dir, "older.sqlite");
    const first = fixtureStore(path);
    expect(tables(first)).toEqual([]);
    const { credential } = createCredential(first, { kind: "assistant", name: "c", scopes: [] }, t0);
    first.close();
    const reopened = fixtureStore(path);
    expect(tables(reopened)).toEqual([]);
    expect(countAssistantCall(reopened, credential.id, 5, t0)).toBe(true);
    expect(tables(reopened)).toEqual(["assistant_save_claims", "assistant_usage"]);
    reopened.close();
    const again = fixtureStore(path);
    expect(assistantUsageToday(again, credential.id, t0)).toEqual({ calls: 1, saves: 0 });
    again.close();
  });

  it("a database written by this build still reads with the previous credential reader (rollback)", () => {
    // The previous reader's rules, copied from 7d9edec0:packages/data/src/credentials.ts (kinds, prefix, row parser,
    // list by kind): it knows only `extension` and `shx_`.
    const OLD_KINDS = ["extension"];
    const oldParse = (r: Record<string, unknown>) => {
      let scopes: unknown;
      try {
        scopes = JSON.parse(r.scopes_json as string);
      } catch {
        return null;
      }
      if (typeof r.id !== "string" || !OLD_KINDS.includes(r.kind as string) || typeof r.name !== "string" || !Array.isArray(scopes)) return null;
      return { id: r.id, kind: r.kind as string };
    };
    type OldStore = { prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] } };
    const oldVerify = (store: OldStore, token: string) => {
      if (!token.startsWith("shx_")) return null;
      const r = store.prepare("SELECT * FROM credentials WHERE workspace_id = :workspace AND user_id = :actor AND hash = ?").get(hashCredentialToken(token)) as Record<string, unknown> | undefined;
      return r ? oldParse(r) : null;
    };
    const oldList = (store: OldStore, kind: string) =>
      (store.prepare("SELECT id, kind, name, browser, scopes_json, created_at, last_used_at, expires_at, revoked_at FROM credentials WHERE workspace_id = :workspace AND user_id = :actor AND kind = ? ORDER BY created_at DESC").all(kind) as Record<string, unknown>[])
        .map(oldParse)
        .filter((c) => c !== null);
    const oldListAll = (store: OldStore) =>
      (store.prepare("SELECT * FROM credentials WHERE workspace_id = :workspace AND user_id = :actor").all() as Record<string, unknown>[]).map(oldParse).filter((c) => c !== null);

    // Its own folder: a fresh stash.db next to another test's canvas.db is refused.
    const sub = join(dir, "rollback");
    mkdirSync(sub, { recursive: true });
    const path = join(sub, "stash.sqlite");
    const now = fixtureStore(path);
    const ext = createCredential(now, { kind: "extension", name: "saver", scopes: ["save"] }, t0);
    const asst = createCredential(now, { kind: "assistant", name: "claude", scopes: ["library:read", "saves:create"] }, t0);
    expect(countAssistantCall(now, asst.credential.id, 5, t0)).toBe(true);
    // A finished claim (its item id need not exist for the reader check; items are not part of this test).
    const claim = claimAssistantSave(now, asst.credential.id, "k", t0);
    if (claim.state !== "claimed") throw new Error("unreachable");
    expect(completeAssistantClaim(now, asst.credential.id, "k", claim.claimId, "u_rollback", t0)).toBe(true);
    expect(countAssistantSave(now, asst.credential.id, 5, t0)).toBe(true);
    now.close();

    const old = fixtureStore(path);
    expect(tables(old)).toEqual(["assistant_save_claims", "assistant_usage"]);
    expect(oldVerify(old, asst.token)).toBeNull();
    expect(oldVerify(old, "shx_" + asst.token.slice(4))).toBeNull();
    // Even a row found by hash is dropped by the old parser: its kind is unknown there.
    const row = old.prepare("SELECT * FROM credentials WHERE workspace_id = :workspace AND user_id = :actor AND hash = ?").get(hashCredentialToken(asst.token)) as Record<string, unknown>;
    expect(row.kind).toBe("assistant");
    expect(oldParse(row)).toBeNull();
    expect(oldVerify(old, ext.token)).toEqual({ id: ext.credential.id, kind: "extension" });
    expect(oldList(old, "extension")).toEqual([{ id: ext.credential.id, kind: "extension" }]);
    expect(oldListAll(old)).toEqual([{ id: ext.credential.id, kind: "extension" }]);
    old.close();
  });

  it("counts calls and saves per UTC day and stops at the cap", () => {
    const store = fixtureStore(":memory:");
    const { credential } = createCredential(store, { kind: "assistant", name: "c", scopes: [] }, t0);
    for (let i = 0; i < 3; i += 1) expect(countAssistantCall(store, credential.id, 3, t0)).toBe(true);
    expect(countAssistantCall(store, credential.id, 3, t0)).toBe(false);
    expect(countAssistantSave(store, credential.id, 1, t0)).toBe(true);
    expect(countAssistantSave(store, credential.id, 1, t0)).toBe(false);
    expect(assistantUsageToday(store, credential.id, t0)).toEqual({ calls: 3, saves: 1 });
    expect(countAssistantCall(store, credential.id, 3, at(DAY))).toBe(true);
    expect(assistantUsageToday(store, credential.id, at(DAY))).toEqual({ calls: 1, saves: 0 });
    store.close();
  });
});

describe("assistant save claims", () => {
  const item = () => buildUserItem(CreateItemInputSchema.parse(CREATE_INPUTS.image), { now: t0.toISOString() });

  it("claims once, blocks a second taker, replays a finished save and takes over stale or orphaned claims", () => {
    const store = fixtureStore(":memory:");
    const { credential } = createCredential(store, { kind: "assistant", name: "c", scopes: [] }, t0);
    const id = credential.id;
    const first = claimAssistantSave(store, id, "k", t0);
    expect(first.state).toBe("claimed");
    expect(claimAssistantSave(store, id, "k", at(1000)).state).toBe("busy");
    // Stale unfinished claim: taken over, and the old claim id can no longer finish.
    const taken = claimAssistantSave(store, id, "k", at(ASSISTANT_CLAIM_STALE_MS));
    expect(taken.state).toBe("claimed");
    const saved = item();
    store.putItem(saved);
    if (first.state !== "claimed" || taken.state !== "claimed") throw new Error("unreachable");
    expect(completeAssistantClaim(store, id, "k", first.claimId, saved.id, at(ASSISTANT_CLAIM_STALE_MS))).toBe(false);
    expect(completeAssistantClaim(store, id, "k", taken.claimId, saved.id, at(ASSISTANT_CLAIM_STALE_MS))).toBe(true);
    expect(claimAssistantSave(store, id, "k", at(ASSISTANT_CLAIM_STALE_MS + 1000))).toEqual({ state: "done", itemId: saved.id });
    // After 24 hours the finished claim no longer answers; a new save is claimed.
    expect(claimAssistantSave(store, id, "k", at(ASSISTANT_CLAIM_STALE_MS + ASSISTANT_REPLAY_MS)).state).toBe("claimed");
    // A finished claim whose item is gone is taken over at once.
    const second = claimAssistantSave(store, id, "gone", t0);
    if (second.state !== "claimed") throw new Error("unreachable");
    expect(completeAssistantClaim(store, id, "gone", second.claimId, "it_missing", t0)).toBe(true);
    expect(claimAssistantSave(store, id, "gone", at(1000)).state).toBe("claimed");
    store.close();
  });

  it("releases only its own unfinished claim, and claims go with their credential", () => {
    const store = fixtureStore(":memory:");
    const { credential } = createCredential(store, { kind: "assistant", name: "c", scopes: [] }, t0);
    const c = claimAssistantSave(store, credential.id, "k", t0);
    if (c.state !== "claimed") throw new Error("unreachable");
    releaseAssistantClaim(store, credential.id, "k", "someone-else");
    expect(assistantClaimExists(store, credential.id, "k")).toBe(true);
    releaseAssistantClaim(store, credential.id, "k", c.claimId);
    expect(assistantClaimExists(store, credential.id, "k")).toBe(false);
    claimAssistantSave(store, credential.id, "k2", t0);
    countAssistantCall(store, credential.id, 5, t0);
    revokeCredential(store, credential.id, t0);
    expect(assistantClaimExists(store, credential.id, "k2")).toBe(true);
    store.db.prepare("DELETE FROM credentials WHERE id = ?").run(credential.id);
    expect(assistantClaimExists(store, credential.id, "k2")).toBe(false);
    expect(assistantUsageToday(store, credential.id, t0)).toEqual({ calls: 0, saves: 0 });
    store.close();
    void Store;
  });
});
