import { afterEach, describe, expect, it } from "vitest";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { EXACT_REMOVALS, EXACT_RESTORES, readExactConfirmed } from "../src/server";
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
