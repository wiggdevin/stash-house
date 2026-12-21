import { afterEach, describe, expect, it } from "vitest";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { canvasDocName, EXACT_REFUSED_CODE, ops, remove, rename } from "@stash/doc";
import * as Y from "yjs";
import { EXACT_REMOVALS, EXACT_RESTORES, readExactConfirmed, RESTORE_REFUSED_REASON, STALE_REMOVAL_REASON } from "../src/server";
import { createHarness, pause, settled, setDefaultOrigins, until } from "./harness";

// Review of 99d86ba (#5, finding 1): an exact peer took ordinary sync as proof that this server checks its writes. The
// server now says so, on every sync step 1 of an exact connection and before the sync step 2 reply that makes the
// provider synced (exactConfirmedMessage). A peer that is synced without it fails closed. Plain writers and observers
// are never told, and a connection that asks for an unknown value, or for exact writes while observing, is refused.

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);

/** What a provider hears, in order, from its creation: each exact confirmation, other stateless messages, and synced. */
function listen(provider: HocuspocusProvider): string[] {
  const heard: string[] = [];
  provider.on("stateless", ({ payload }: { payload: string }) => { const mode = readExactConfirmed(payload); heard.push(mode ? `confirmed ${mode}` : "stateless"); });
  provider.on("synced", ({ state }: { state: boolean }) => { if (state) heard.push("synced"); });
  return heard;
}

describe("sync server confirms exact writes before an exact peer is synced", { timeout: 30_000 }, () => {
  it.each([EXACT_REMOVALS, EXACT_RESTORES])("confirms %s to each exact connection, before synced", async (mode) => {
    const s = await h.start(), canvasId = `confirm-${mode}`;
    for (let i = 0; i < 2; i++) {
      const peer = h.connect(s.port, canvasId, { query: `?stash_exact=${mode}` }), heard = listen(peer.provider);
      await until(() => settled(peer.provider), "synced");
      expect(heard[0]).toBe(`confirmed ${mode}`);
      expect(heard).toContain("synced");
      expect(heard.filter((e) => e.startsWith("confirmed"))).toEqual([`confirmed ${mode}`]);
      expect(peer.closes).toEqual([]);
    }
  });

  it.each(["", "?stash_access=observe"])("never tells a plain writer or an observer (%s)", async (query) => {
    const s = await h.start(), canvasId = `confirm-none-${query ? "observe" : "plain"}`;
    await h.synced(s.port, canvasId); // an observer opens only a canvas that is set up already
    const peer = h.connect(s.port, canvasId, { query }), heard = listen(peer.provider);
    await until(() => peer.provider.isSynced, "synced");
    await pause(200);
    expect(heard).toEqual(["synced"]);
  });

  it.each(["?stash_exact=everything", "?stash_exact=restores&stash_access=observe", "?stash_exact=removals&stash_exact=restores"])(
    "refuses %s and confirms nothing", async (query) => {
      const s = await h.start(), canvasId = `confirm-denied-${query.length}`;
      const peer = h.connect(s.port, canvasId, { query }), heard = listen(peer.provider);
      await until(() => peer.failed() || peer.closes.length > 0, "the refusal");
      await pause(200);
      expect(peer.provider.isSynced).toBe(false);
      expect(heard).toEqual([]);
    });
});

// Review of e812d5f, warning A: the server closes a refused writer's document with EXACT_REFUSED_CODE, but Hocuspocus
// sends a peer only the reason, and the provider reports it with code 1000. The contract is the reason: a peer matches on
// STALE_REMOVAL_REASON or RESTORE_REFUSED_REASON, never on the code.
describe("an exact refusal reaches the peer as its reason", { timeout: 30_000 }, () => {
  it.each([[EXACT_REMOVALS, STALE_REMOVAL_REASON], [EXACT_RESTORES, RESTORE_REFUSED_REASON]] as const)(
    "a %s peer's write without its base: the provider sees code 1000 with the reason %s", async (mode, reason) => {
      const s = await h.start(), canvasId = `refusal-${mode}`, name = canvasDocName("personal", canvasId);
      const person = await h.synced(s.port, canvasId);
      const x = ops.placeItem(person.doc, { itemId: "x", itemKind: "image", x: 0, y: 0 }, "local-user");
      await until(() => settled(person.provider), "the item stored");
      const peer = await h.synced(s.port, canvasId, { query: `?stash_exact=${mode}` });
      await until(() => peer.doc.getMap("artboards").has(x), "the item at the peer");
      const events: { code: number; reason: string }[] = [];
      peer.provider.on("close", ({ event }: { event: { code: number; reason: string } }) => { events.push({ code: event.code, reason: event.reason }); });
      const live = () => s.hocuspocus.documents.get(name) as unknown as Y.Doc, before = Y.encodeStateVector(live());
      if (mode === EXACT_REMOVALS) remove(peer.doc, [x], "local-user"); else rename(peer.doc, x, "X", "local-user");
      await until(() => events.length > 0, "the refusal");
      peer.provider.destroy();
      expect(events[0]).toEqual({ code: 1000, reason });
      expect(events.map((e) => e.code)).not.toContain(EXACT_REFUSED_CODE);
      expect(Y.encodeStateVector(live())).toEqual(before);
    });
});
