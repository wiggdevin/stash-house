// The agent's canvas peer rejoins after its first grant has expired (fixback D item 5). Fixtures are synthetic.
import { ensurePersonalOwner, getIdentityStore, getStore, mintSyncGrant } from "@stash/data";
import { canvasDocName, ops } from "@stash/doc";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CanvasPeer, freshGrantToken } from "../../../packages/agent/src/peer";
import { DEFAULT_ALLOWED_ORIGINS, type SyncServerHandle } from "../src/server";
import { withFixtureDoc, startTestSync } from "./fixture";

process.env.STASH_SYNC_ORIGINS = DEFAULT_ALLOWED_ORIGINS.join(",");

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

async function start(): Promise<SyncServerHandle> {
  const dir = mkdtempSync(join(tmpdir(), "stash-regrant-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const s = await startTestSync({ identity: getIdentityStore(), dbPath: join(dir, "canvas.db"), resolveItem: id => ({ id, kind: "image" }) });
  cleanups.push(() => s.stop());
  return s;
}
/** A grant for the canvas; `age` ms old, so it expires 300 000 - age ms from now. */
function grant(canvasId: string, age = 0) {
  const identity = getIdentityStore(), scope = ensurePersonalOwner(identity);
  getStore(scope).registerCanvas(canvasId, canvasId);
  const g = mintSyncGrant(identity, { ...scope, canvasId, purpose: "browser", sessionId: null, jobId: null }, "open", Date.now() - age)!;
  return { documentName: canvasDocName("personal", canvasId), token: g.token };
}
async function until(cond: () => boolean, what: string, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}

/** Open a peer whose first grant expires in about 1 s, wait past it, then drop its socket so the provider reconnects. */
async function reconnectAfterExpiry(canvasId: string, token: (first: ReturnType<typeof grant>) => string | (() => Promise<string>)) {
  const s = await start();
  const first = grant(canvasId, 299_000);
  const peer = await CanvasPeer.open({ url: `ws://127.0.0.1:${s.port}`, canvasId, documentName: first.documentName, token: token(first), agentName: "agent:test", timeoutMs: 3000 });
  cleanups.push(() => peer.close());
  let refused = false;
  peer.provider.on("authenticationFailed", () => { refused = true; });
  await new Promise(r => setTimeout(r, 1300));
  peer.provider.configuration.websocketProvider.webSocket?.close();
  await until(() => !peer.live(), "the connection to drop");
  return { s, peer, refused: () => refused };
}

it("a reconnect after the first grant expired fetches a fresh grant, is admitted, and a canvas write lands", async () => {
  let fetches = 0;
  const { s, peer } = await reconnectAfterExpiry("regrant-fresh", first => freshGrantToken(first, async () => { fetches++; return grant("regrant-fresh"); }));
  await until(() => fetches >= 1 && peer.live(), "the reconnect with a fresh grant");
  ops.placeItem(peer.doc, { itemId: "syn-after", itemKind: "image", x: 0, y: 0 }, "agent:test");
  await peer.flush();
  const ids = await withFixtureDoc(s.hocuspocus, "regrant-fresh", doc => ops.listItemNodes(doc).map(n => n.itemId));
  expect(ids).toContain("syn-after");
}, 15_000);

it("control: the same reconnect with the first grant as a fixed token is refused", async () => {
  const { refused } = await reconnectAfterExpiry("regrant-static", first => first.token);
  await until(refused, "the refusal");
  expect(refused()).toBe(true);
}, 15_000);

it("a fresh grant for another document is refused, not used", async () => {
  const first = { documentName: canvasDocName("personal", "one"), token: "a".repeat(43) };
  const token = freshGrantToken(first, async () => ({ documentName: canvasDocName("personal", "two"), token: "b".repeat(43) }));
  expect(await token()).toBe(first.token);
  await expect(token()).rejects.toThrow("canvas grant refused");
});

it("a fresh-grant fetch that fails with a network error once falls back to the last grant: the peer reconnects and a write lands", async () => {
  const s = await start();
  const first = grant("regrant-netfail");
  let fetches = 0;
  const token = freshGrantToken(first, async () => {
    fetches++;
    if (fetches === 1) throw new TypeError("fetch failed");
    return grant("regrant-netfail");
  });
  const peer = await CanvasPeer.open({ url: `ws://127.0.0.1:${s.port}`, canvasId: "regrant-netfail", documentName: first.documentName, token, agentName: "agent:test", timeoutMs: 3000 });
  cleanups.push(() => peer.close());
  peer.provider.configuration.websocketProvider.webSocket?.close();
  await until(() => !peer.live(), "the connection to drop");
  await until(() => fetches >= 1 && peer.live(), "the reconnect with the last grant");
  ops.placeItem(peer.doc, { itemId: "syn-netfail", itemKind: "image", x: 0, y: 0 }, "agent:test");
  await peer.flush();
  const ids = await withFixtureDoc(s.hocuspocus, "regrant-netfail", doc => ops.listItemNodes(doc).map(n => n.itemId));
  expect(ids).toContain("syn-netfail");
}, 15_000);

it("a refusal from the grant route stays terminal", async () => {
  const first = { documentName: canvasDocName("personal", "one"), token: "a".repeat(43) };
  const token = freshGrantToken(first, async () => { throw new Error("canvas grant refused"); });
  expect(await token()).toBe(first.token);
  await expect(token()).rejects.toThrow("canvas grant refused");
});
