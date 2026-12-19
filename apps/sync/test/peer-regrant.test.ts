import { ensurePersonalOwner, getIdentityStore, getStore, mintSyncGrant } from "@stash/data";
import { canvasDocName, ops } from "@stash/doc";
import { afterEach, expect, it } from "vitest";
import { CanvasPeer, freshGrantToken } from "../../../packages/agent/src/peer";
import { withFixtureDoc } from "./fixture";
import { createHarness, pause, setDefaultOrigins, until } from "./harness";

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);

function grant(canvasId: string, age = 0) {
  const identity = getIdentityStore(), scope = ensurePersonalOwner(identity);
  getStore(scope).registerCanvas(canvasId, canvasId);
  const g = mintSyncGrant(identity, { ...scope, canvasId, purpose: "browser", sessionId: null, jobId: null }, "open", Date.now() - age)!;
  return { documentName: canvasDocName("personal", canvasId), token: g.token };
}

async function openAndDrop(canvasId: string, age: number, makeToken: (first: ReturnType<typeof grant>) => string | (() => Promise<string>)) {
  const s = await h.start(), first = grant(canvasId, age);
  const peer = await CanvasPeer.open({ url: `ws://127.0.0.1:${s.port}`, canvasId, documentName: first.documentName, token: makeToken(first), agentName: "agent:test", timeoutMs: 3000 });
  h.track(() => peer.close());
  let refused = false;
  peer.provider.on("authenticationFailed", () => { refused = true; });
  if (age > 0) await pause(1300);
  peer.provider.configuration.websocketProvider.webSocket?.close();
  await until(() => !peer.live(), "drop");
  return { s, peer, refused: () => refused };
}

it.each([
  ["after expiry with fresh grant", "regrant-fresh", 299_000, "syn-after", false],
  ["after one network error falling back to last grant", "regrant-netfail", 0, "syn-netfail", true],
] as const)("reconnects %s and lands writes", async (_, canvasId, age, itemId, failOnce) => {
  let fetches = 0;
  const { s, peer } = await openAndDrop(canvasId, age, (first) =>
    freshGrantToken(first, async () => (++fetches === 1 && failOnce ? Promise.reject(new TypeError("fetch failed")) : grant(canvasId))));
  await until(() => fetches >= 1 && peer.live(), "reconnect");
  ops.placeItem(peer.doc, { itemId, itemKind: "image", x: 0, y: 0 }, "agent:test");
  await peer.flush();
  expect(await withFixtureDoc(s.hocuspocus, canvasId, (d) => ops.listItemNodes(d).map((n) => n.itemId))).toContain(itemId);
}, 15_000);

it("control: reconnecting with an expired static token is refused", async () => {
  const { refused } = await openAndDrop("regrant-static", 299_000, (first) => first.token);
  await until(refused, "refusal");
  expect(refused()).toBe(true);
}, 15_000);

it.each([
  ["wrong document", async () => ({ documentName: canvasDocName("personal", "two"), token: "b".repeat(43) })],
  ["route refusal", async () => { throw new Error("canvas grant refused"); }],
] as const)("freshGrantToken stays terminal on %s", async (_, fetchNext) => {
  const first = { documentName: canvasDocName("personal", "one"), token: "a".repeat(43) }, token = freshGrantToken(first, fetchNext);
  expect(await token()).toBe(first.token);
  await expect(token()).rejects.toThrow("canvas grant refused");
});
