// @vitest-environment node
import { fixtureScope } from "../fixture-store";
/**
 * Slice 2F fix 7: Cancel in the extension ends the pending pairing on the server. A cancelled request can never be
 * approved or collected; only the verifier's holder may cancel; a web page cannot call the route.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "stash-pair-cancel-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");
delete process.env.STASH_EXT_IDS;

const { getStore } = await import("@stash/data");
const { startPair, decidePair, pollPair, cancelPair, pendingPairs } = await import("@/ext-server/pairing");
const route = await import("@/app/api/ext/pair/cancel/route");

const EXT_ORIGIN = "chrome-extension://omfligbknbaighjgoaldjeoojnmficbm";
let clock = Date.now();
function fresh() {
  clock += 61_000; // pair/start allows 5 a minute
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const out = startPair({ clientName: "Stash House Saver", browser: "chrome", challenge }, clock);
  if (!out.ok) throw new Error("start refused");
  return { id: out.pair.id, verifier };
}
const call = (body: unknown, origin = EXT_ORIGIN) =>
  route.POST(
    new Request("http://127.0.0.1:5458/api/ext/pair/cancel", {
      method: "POST",
      headers: { origin, "sec-fetch-site": origin === EXT_ORIGIN ? "none" : "cross-site", "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

describe("cancelPair", () => {
  it("pending → 200; it leaves the approval list, cannot be approved, and poll says closed", () => {
    const p = fresh();
    expect(cancelPair(p.id, p.verifier, clock)).toBe(200);
    expect(pendingPairs(clock).some((x) => x.id === p.id)).toBe(false);
    expect(decidePair(p.id, true, clock)).toBe(410);
    expect(pollPair(fixtureScope(), p.id, p.verifier, clock).status).toBe(410);
  });
  it("approved but not collected → 200, and no token is ever issued", () => {
    const p = fresh();
    expect(decidePair(p.id, true, clock)).toBe(200);
    expect(cancelPair(p.id, p.verifier, clock)).toBe(200);
    expect(pollPair(fixtureScope(), p.id, p.verifier, clock).status).toBe(410);
  });
  it("wrong verifier → 403 and the request stays pending", () => {
    const p = fresh();
    expect(cancelPair(p.id, randomBytes(32).toString("base64url"), clock)).toBe(403);
    expect(pollPair(fixtureScope(), p.id, p.verifier, clock).status).toBe(202);
  });
  it("collected, cancelled twice or expired → 410; unknown → 404", () => {
    const a = fresh();
    decidePair(a.id, true, clock);
    expect(pollPair(fixtureScope(), a.id, a.verifier, clock).status).toBe(200);
    expect(cancelPair(a.id, a.verifier, clock)).toBe(410);
    const b = fresh();
    cancelPair(b.id, b.verifier, clock);
    expect(cancelPair(b.id, b.verifier, clock)).toBe(410);
    const c = fresh();
    expect(cancelPair(c.id, c.verifier, clock + 6 * 60_000)).toBe(410);
    expect(cancelPair(`pr_${"0".repeat(32)}`, c.verifier, clock)).toBe(404);
  });
});

describe("POST /api/ext/pair/cancel", () => {
  it("the extension cancels its own request → 200; a second time → 410", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const out = startPair({ clientName: "Saver", browser: "chrome", challenge: createHash("sha256").update(verifier).digest("base64url") });
    if (!out.ok) throw new Error("start refused");
    expect((await call({ pairId: out.pair.id, verifier })).status).toBe(200);
    expect((await call({ pairId: out.pair.id, verifier })).status).toBe(410);
  });
  it("a web page origin → 403 and the request stays pending; a bad body → 400; unknown → JSON 404", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const out = startPair({ clientName: "Saver", browser: "chrome", challenge: createHash("sha256").update(verifier).digest("base64url") });
    if (!out.ok) throw new Error("start refused");
    expect((await call({ pairId: out.pair.id, verifier }, "https://evil.example")).status).toBe(403);
    expect(pollPair(fixtureScope(), out.pair.id, verifier).status).toBe(202);
    expect((await call({ pairId: "nope", verifier })).status).toBe(400);
    const missing = await call({ pairId: `pr_${"a".repeat(32)}`, verifier });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toContain("application/json");
  });
});
