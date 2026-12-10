// Not in tsc (no @types/node in this package); Node strips the types and runs it.
// Response guards and input fitting of the Saver's API client (node --test; Node strips the types).
import assert from "node:assert/strict";
import { test } from "node:test";
import { asPairStart, asPairToken, asRecent, fitMeta, normalServerUrl, type SaveMeta } from "../src/api.ts";

const item = { id: "u_1", kind: "image", title: "T", createdAt: "2026-12-08T00:00:00Z", rights: { basis: "unreviewed" }, provenance: { sourceUrl: "https://x.example/a.png" } };

test("pair start: a well-formed answer passes, a bad user code throws", () => {
  const ok = { pairId: "pr_1", userCode: "ABCD-EF23", approveUrl: "http://127.0.0.1:5356/connect-extension", expiresAt: "2027-01-01T00:00:00Z" };
  assert.equal(asPairStart(ok).userCode, "ABCD-EF23");
  assert.throws(() => asPairStart({ ...ok, userCode: "<b>hi</b>" }));
  assert.throws(() => asPairStart(null));
});

test("pair token: only an shx_ token with string scopes", () => {
  const ok = { token: "shx_" + "a".repeat(43), tokenId: "cr_1", scopes: ["saves:create"], expiresAt: "x" };
  assert.equal(asPairToken(ok).tokenId, "cr_1");
  assert.throws(() => asPairToken({ ...ok, token: "sht_" + "a".repeat(43) }));
  assert.throws(() => asPairToken({ ...ok, scopes: [1] }));
});

test("recent: items need rights.basis", () => {
  assert.equal(asRecent({ items: [item] })[0]!.rights.basis, "unreviewed");
  assert.throws(() => asRecent({ items: [{ ...item, rights: {} }] }));
  assert.throws(() => asRecent({}));
});

test("server url: loopback http, or an https origin the person typed", () => {
  assert.equal(normalServerUrl("http://127.0.0.1:5356/x"), "http://127.0.0.1:5356");
  assert.equal(normalServerUrl("http://localhost:5340"), "http://localhost:5340");
  assert.equal(normalServerUrl(" https://stash.example.test:5690/connect-extension?x=1#y "), "https://stash.example.test:5690", "origin only");
  assert.equal(normalServerUrl("https://stash.example.test"), "https://stash.example.test");
  assert.equal(normalServerUrl("HTTPS://Stash.Example.Test:443/"), "https://stash.example.test", "default port dropped, host lower-cased");
  assert.equal(normalServerUrl("http://stash.example.test:5690"), null, "plain http to a non-loopback host");
  assert.equal(normalServerUrl("http://127.0.0.1.evil.example"), null);
  assert.equal(normalServerUrl("http://user@127.0.0.1:5356"), null);
  assert.equal(normalServerUrl("https://user@stash.example.test"), null, "credentials in the address");
  assert.equal(normalServerUrl("https://user:pw@stash.example.test"), null);
  assert.equal(normalServerUrl("https://:pw@stash.example.test"), null);
  for (const other of ["ftp://stash.example.test", "ws://127.0.0.1:5341", "wss://stash.example.test", "file:///tmp/x", "chrome-extension://abc/", "javascript:alert(1)", "data:text/plain,x", "stash.example.test", ""]) {
    assert.equal(normalServerUrl(other), null, other);
  }
});

test("fitMeta cuts page text to the server's limits and drops bad sizes", () => {
  const m: SaveMeta = { kind: "image", pageUrl: "https://p.example", pageTitle: "t".repeat(300), alt: "a".repeat(600), width: 0, height: 10.5, assetUrl: "data:x", method: "panel", clientSaveId: "id", extVersion: "0.1.0" };
  const f = fitMeta(m);
  assert.equal(f.pageTitle.length, 200);
  assert.equal(f.alt!.length, 500);
  assert.equal("width" in f, false);
  assert.equal("height" in f, false);
  assert.equal("assetUrl" in f, false);
});

test("revokeSelf posts to /api/ext/me/revoke with the bearer token, no cookies (review W7)", async () => {
  const { Client } = await import("../src/api.ts");
  const real = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  try {
    globalThis.fetch = (async (u: RequestInfo | URL, init: RequestInit = {}) => {
      calls.push({ url: String(u), init });
      return Response.json({ revoked: true });
    }) as typeof fetch;
    await new Client("http://127.0.0.1:5372", "shx_" + "a".repeat(43)).revokeSelf();
    assert.equal(calls[0]!.url, "http://127.0.0.1:5372/api/ext/me/revoke");
    assert.equal(calls[0]!.init.method, "POST");
    assert.equal(calls[0]!.init.credentials, "omit");
    assert.equal(new Headers(calls[0]!.init.headers).get("authorization"), "Bearer shx_" + "a".repeat(43));
  } finally {
    globalThis.fetch = real;
  }
});
