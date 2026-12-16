// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Wave 3 audit (opus-web-small-r3-0): a credential insert that fails while a poll collects an approved pairing must
 * not end the pairing. The request stays approved, so the next poll gets the token.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const fail = { next: false };
vi.mock("@stash/data", async (importOriginal) => {
  const real = await importOriginal<typeof import("@stash/data")>();
  return {
    ...real,
    createCredential: (...a: Parameters<typeof real.createCredential>) => {
      if (fail.next) {
        fail.next = false;
        throw new Error("SQLITE_BUSY: database is locked");
      }
      return real.createCredential(...a);
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), "stash-pair-collect-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { getStore } = await import("@stash/data");
const { startPair, decidePair, pollPair } = await import("@/ext-server/pairing");

afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("pollPair", () => {
  it("a failed credential insert leaves the approved pairing collectable; the next poll gets the token", () => {
    const now = Date.now();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const out = startPair({ clientName: "Stash House Saver", browser: "chrome", challenge }, now);
    if (!out.ok) throw new Error("start refused");
    expect(decidePair(out.pair.id, true, now)).toBe(200);
    fail.next = true;
    expect(() => pollPair(fixtureScope(), out.pair.id, verifier, now)).toThrow(/SQLITE_BUSY/);
    const again = pollPair(fixtureScope(), out.pair.id, verifier, now);
    expect(again.status).toBe(200);
    expect(pollPair(fixtureScope(), out.pair.id, verifier, now).status).toBe(410);
  });
});
