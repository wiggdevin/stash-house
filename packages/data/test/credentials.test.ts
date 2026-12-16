import { fixtureStore } from "./fixture-store";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CREDENTIAL_MAX_AGE_MS, CREDENTIAL_TTL_MS, Store, createCredential, credentialBytesToday, releaseCredentialBytes, reserveCredentialBytes, hashCredentialToken, listCredentials, revokeCredential, touchCredential, verifyCredential } from "../src/index";

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-12-08T00:00:00.000Z");
const at = (days: number) => new Date(t0.getTime() + days * DAY);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("credentials repository", () => {
  it("creates, verifies by hash and revokes; the raw token is never stored", () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-cred-"));
    dirs.push(dir);
    const store = fixtureStore(join(dir, "store.sqlite"));
    const { credential, token } = createCredential(store, { kind: "extension", name: "Chrome on Studio", browser: "chrome", scopes: ["save", "boards:read"] }, t0);
    expect(credential).toMatchObject({ kind: "extension", name: "Chrome on Studio", browser: "chrome", scopes: ["save", "boards:read"], lastUsedAt: null, revokedAt: null });
    expect(credential.expiresAt).toBe(new Date(t0.getTime() + CREDENTIAL_TTL_MS).toISOString());
    const row = store.db.prepare("SELECT hash FROM credentials WHERE id = ?").get(credential.id) as { hash: string };
    expect(row.hash).toBe(hashCredentialToken(token));
    expect(row.hash).not.toContain(token);

    expect(verifyCredential(store, token, "extension", at(1))?.id).toBe(credential.id);
    expect(verifyCredential(store, token + "x", "extension", at(1))).toBeNull();
    expect(verifyCredential(store, "", "extension", at(1))).toBeNull();

    // No file of the database (main, -wal, -shm) holds the raw token.
    for (const f of readdirSync(dir).filter(f=>f.startsWith("store.sqlite"))) expect(readFileSync(join(dir, f)).includes(Buffer.from(token))).toBe(false);

    expect(revokeCredential(store, credential.id, at(2))).toBe(true);
    expect(revokeCredential(store, credential.id, at(3))).toBe(true);
    expect(verifyCredential(store, token, "extension", at(2))).toBeNull();
    expect(touchCredential(store, credential.id, at(2))).toBeNull();
    expect((store.db.prepare("SELECT revoked_at FROM credentials WHERE id = ?").get(credential.id) as { revoked_at: string }).revoked_at).toBe(at(2).toISOString());
    expect(revokeCredential(store, "cr_missing", at(2))).toBe(false);
    store.close();
  });

  it("expires after 30 idle days, renews on use and never lives past 90 days", () => {
    const store = fixtureStore(":memory:");
    const { credential, token } = createCredential(store, { kind: "extension", name: "c", scopes: [] }, t0);
    expect(verifyCredential(store, token, "extension", at(30))).toBeNull();
    expect(touchCredential(store, credential.id, at(29))?.expiresAt).toBe(at(59).toISOString());
    expect(verifyCredential(store, token, "extension", at(58))).not.toBeNull();
    touchCredential(store, credential.id, at(58));
    const capped = touchCredential(store, credential.id, at(80));
    expect(capped?.expiresAt).toBe(new Date(t0.getTime() + CREDENTIAL_MAX_AGE_MS).toISOString());
    expect(capped?.lastUsedAt).toBe(at(80).toISOString());
    expect(verifyCredential(store, token, "extension", at(89))).not.toBeNull();
    expect(verifyCredential(store, token, "extension", at(90))).toBeNull();
    store.close();
  });
  it("refuses a malformed row and bad scopes (review 2026-12-08)", () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-cred-"));
    dirs.push(dir);
    const store = fixtureStore(join(dir, "store.sqlite"));
    const { credential, token } = createCredential(store, { kind: "extension", name: "c", scopes: ["save"] }, t0);
    expect(() => createCredential(store, { kind: "extension", name: "c", scopes: ["Not A Scope"] }, t0)).toThrow(/scopes/);
    const set = (col: string, v: string) => store.db.prepare(`UPDATE credentials SET ${col} = ? WHERE id = ?`).run(v, credential.id);
    set("scopes_json", '{"admin":true}');
    expect(verifyCredential(store, token, "extension", t0)).toBeNull();
    expect(touchCredential(store, credential.id, t0)).toBeNull();
    set("scopes_json", '["save"]');
    expect(verifyCredential(store, token, "extension", t0)).not.toBeNull();
    set("expires_at", "never");
    expect(verifyCredential(store, token, "extension", t0)).toBeNull();
    expect(touchCredential(store, credential.id, t0)).toBeNull();
  });
  it("lists credentials newest first, with no hash and no malformed rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-cred-"));
    dirs.push(dir);
    const store = fixtureStore(join(dir, "store.sqlite"));
    const a = createCredential(store, { kind: "extension", name: "old", scopes: ["save"] }, t0).credential;
    const b = createCredential(store, { kind: "extension", name: "new", scopes: ["save"] }, at(1)).credential;
    const bad = createCredential(store, { kind: "extension", name: "bad", scopes: [] }, at(2)).credential;
    store.db.prepare("UPDATE credentials SET scopes_json = 'nope' WHERE id = ?").run(bad.id);
    const list = listCredentials(store, "extension");
    expect(list.map((c) => c.id)).toEqual([b.id, a.id]);
    expect(JSON.stringify(list)).not.toContain("hash");
  });

  it("counts upload bytes per credential per UTC day and refuses past the cap", () => {
    const store = fixtureStore(":memory:");
    const { credential } = createCredential(store, { kind: "extension", name: "q", scopes: ["save"] }, t0);
    expect(credentialBytesToday(store, credential.id, t0)).toBe(0);
    expect(reserveCredentialBytes(store, credential.id, 60, 100, t0)).toBe(true);
    expect(reserveCredentialBytes(store, credential.id, 41, 100, t0)).toBe(false);
    expect(credentialBytesToday(store, credential.id, t0)).toBe(60);
    expect(reserveCredentialBytes(store, credential.id, 40, 100, t0)).toBe(true);
    expect(credentialBytesToday(store, credential.id, t0)).toBe(100);
    // The next UTC day starts at zero.
    expect(credentialBytesToday(store, credential.id, at(1))).toBe(0);
    expect(reserveCredentialBytes(store, credential.id, 100, 100, at(1))).toBe(true);
    store.close();
  });

  it("releases bytes from the same UTC day, never below zero, and leaves other days alone", () => {
    const store = fixtureStore(":memory:");
    const { credential } = createCredential(store, { kind: "extension", name: "r", scopes: ["save"] }, t0);
    expect(reserveCredentialBytes(store, credential.id, 70, 100, t0)).toBe(true);
    expect(reserveCredentialBytes(store, credential.id, 50, 100, at(1))).toBe(true);
    releaseCredentialBytes(store, credential.id, 30, t0);
    expect(credentialBytesToday(store, credential.id, t0)).toBe(40);
    expect(credentialBytesToday(store, credential.id, at(1))).toBe(50);
    releaseCredentialBytes(store, credential.id, 999, t0);
    expect(credentialBytesToday(store, credential.id, t0)).toBe(0);
    store.close();
  });
});
