// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { addCard, addCardRow, agentOrigin, cardView, createCanvasDoc, getCard, listCards, listItemNodes, LOCAL, ops, setCardFields, setCardRow } from "@stash/doc";
import { cardRows } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { placeOnCanvas } from "@/canvas";
import { reserveTestPort, startTestSync } from "../../../sync/test/fixture";
import { type CleanupList, connectPeer, drainCleanups, grantResponse, startTempSync, until } from "./sync-helpers";

const cleanups: CleanupList = [];
const kit = FIXTURES["design-kit"];
const flushed = (...ps: HocuspocusProvider[]) => until(() => ps.every((p) => p.isSynced && !p.hasUnsyncedChanges), "server ack");
const cardsJson = (d: Y.Doc) => JSON.stringify(listCards(d).map(cardView));
const nodeSummary = (d: Y.Doc) => ops.listItemNodes(d).map((n) => ({ id: n.id, part: n.part ?? null, parentId: n.parentId ?? null, detachedFrom: n.detachedFrom ?? null }));

async function syncedPeer(port: number, canvasId: string, doc = createCanvasDoc()) {
  const peer = connectPeer(cleanups, port, canvasId, "personal", doc);
  await until(() => peer.provider.isSynced, "initial sync");
  return peer;
}

afterEach(async () => {
  await drainCleanups(cleanups);
  vi.unstubAllGlobals();
});

describe("placeOnCanvas against apps/sync", { timeout: 40000 }, () => {
  const startPlaceServer = () =>
    startTempSync(cleanups, "stash-place-", {
      resolveItem: (id) => (id === kit.id ? (kit as never) : id === "existing" ? { id, kind: "image" } : null),
    });

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `/api/items/${kit.id}` ? Response.json({ item: kit }) : grantResponse(url) ?? new Response("{}", { status: 404 }))));
  });

  it("places without overlap and returns the canvas URL", async () => {
    const s = await startPlaceServer();
    const seed = await syncedPeer(s.port, "lib-place");
    ops.placeItem(seed.doc, { itemId: "existing", itemKind: "image", x: 0, y: 0, width: 300, height: 300, cache: { title: "existing" } }, LOCAL);
    await flushed(seed.provider);

    expect(await placeOnCanvas(kit.id, "lib-place", { syncUrl: `ws://127.0.0.1:${s.port}` })).toBe("/canvas/lib-place");
    const { doc } = await syncedPeer(s.port, "lib-place");
    const nodes = listItemNodes(doc);
    expect(nodes.map((n) => n.itemId).sort()).toEqual(["existing", kit.id].sort());
    const [a, b] = nodes.map((n) => ({ l: n.left - n.width / 2, r: n.left + n.width / 2, t: n.top - n.height / 2, btm: n.top + n.height / 2 }));
    expect(a!.l < b!.r && a!.r > b!.l && a!.t < b!.btm && a!.btm > b!.t).toBe(false);
  });

  it("rejects unknown item, unresponsive server, and missing canvas choice", async () => {
    const lease = await reserveTestPort();
    cleanups.push(lease.release);
    const syncUrl = `ws://127.0.0.1:${lease.port}`;
    await expect(placeOnCanvas("nope", "x", { syncUrl })).rejects.toThrow(/not found/);
    await expect(placeOnCanvas(kit.id, "x", { syncUrl, timeoutMs: 300 })).rejects.toThrow(/did not answer/);
    await expect(placeOnCanvas(kit.id)).rejects.toThrow(/Choose a canvas first/);
  });

  it("keeps one deadline across item fetch and rejects immediately on server refusal", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise((_, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))));
    const s = await startPlaceServer();
    const t0 = Date.now();
    await expect(placeOnCanvas(kit.id, "slow", { syncUrl: `ws://127.0.0.1:${s.port}`, timeoutMs: 300 })).rejects.toThrow(/did not load in time/);
    expect(Date.now() - t0).toBeLessThan(2000);

    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === `/api/items/${kit.id}` ? Response.json({ item: kit }) : grantResponse(url) ?? new Response("{}", { status: 404 }))));
    s.hocuspocus.configuration.extensions.push({ async onConnect() { throw new Error("refused for the test"); } });
    const t1 = Date.now();
    await expect(placeOnCanvas(kit.id, "refused", { syncUrl: `ws://127.0.0.1:${s.port}`, timeoutMs: 8000 })).rejects.toThrow(/refused the canvas/);
    expect(Date.now() - t1).toBeLessThan(4000);
  });
});

describe("cards and detach through apps/sync", { timeout: 40000 }, () => {
  it("converges note/checklist edits, concurrent tick + add, agent edit, and server restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-cards-sync-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "canvas.db");
    const s = await startTestSync({ dbPath });
    cleanups.push(() => s.stop());
    const a = await syncedPeer(s.port, "cards1");
    const b = await syncedPeer(s.port, "cards1");

    const note = addCard(a.doc, { cardKind: "note", title: "Brief", body: "Line one", x: 0, y: 0 }, LOCAL);
    const list = addCard(a.doc, { cardKind: "checklist", title: "Todo", rows: [{ text: "First" }], x: 400, y: 0 }, LOCAL);
    await until(() => !!getCard(b.doc, note) && !!getCard(b.doc, list), "cards on tab B");
    expect(cardView(getCard(b.doc, note)!)).toMatchObject({ title: "Brief", body: "Line one" });

    const first = cardView(getCard(a.doc, list)!).rows![0]!.id;
    setCardRow(a.doc, list, first, { done: true }, LOCAL);
    const second = addCardRow(b.doc, list, { text: "Second" }, LOCAL);
    await flushed(a.provider, b.provider);
    await until(() => cardsJson(a.doc) === cardsJson(b.doc), "converged rows");
    expect(cardView(getCard(a.doc, list)!).rows!.map((r) => [r.id, r.text, r.done])).toEqual([[first, "First", true], [second, "Second", false]]);

    setCardFields(b.doc, note, { body: "Line one\nFrom the agent" }, agentOrigin("dock"));
    await until(() => getCard(a.doc, note)?.body === "Line one\nFrom the agent", "agent edit on tab A");
    await flushed(a.provider, b.provider);
    const final = cardsJson(a.doc);

    a.provider.destroy();
    b.provider.destroy();
    await s.stop();
    const again = await startTestSync({ dbPath });
    cleanups.push(() => again.stop());
    const c = await syncedPeer(again.port, "cards1");
    await until(() => listCards(c.doc).length === 2, "cards after restart");
    expect(cardsJson(c.doc)).toBe(final);
  });

  it("accepts concurrent 99-row offline reconnect batch and disables adding past 100 rows", async () => {
    const s = await startTempSync(cleanups, "stash-cards-cap-");
    const a = await syncedPeer(s.port, "cards-cap");
    const list = addCard(a.doc, { cardKind: "checklist", rows: Array.from({ length: 99 }, (_, i) => ({ text: `row ${i}` })), x: 0, y: 0 }, LOCAL);
    const note = addCard(a.doc, { cardKind: "note", x: 600, y: 0 }, LOCAL);
    await flushed(a.provider);

    const offline = createCanvasDoc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(a.doc));
    addCardRow(offline, list, { text: "B's row" }, LOCAL);
    setCardFields(offline, note, { body: "B's offline note" }, LOCAL);
    addCardRow(a.doc, list, { text: "A's row" }, LOCAL);
    await flushed(a.provider);

    const b = await syncedPeer(s.port, "cards-cap", offline);
    await flushed(a.provider, b.provider);
    await until(() => cardsJson(a.doc) === cardsJson(b.doc), "converged after reconnect");
    expect(b.closed).toEqual([]);
    for (const d of [a.doc, b.doc]) {
      expect(cardRows(getCard(d, list)!)).toHaveLength(101);
      expect(cardRows(getCard(d, list)!).slice(99).map((r) => r.text).sort()).toEqual(["A's row", "B's row"]);
      expect(getCard(d, note)?.body).toBe("B's offline note");
      expect(() => addCardRow(d, list, { text: "102" }, LOCAL)).toThrow(/already has 100 rows/);
    }
    setCardRow(b.doc, list, cardRows(getCard(b.doc, list)!)[100]!.id, { done: true }, LOCAL);
    await flushed(a.provider, b.provider);
    await until(() => cardRows(getCard(a.doc, list)!)[100]?.done === true, "tick past limit");
    expect(b.closed).toEqual([]);

    const c = await syncedPeer(s.port, "cards-cap");
    await until(() => cardsJson(c.doc) === cardsJson(a.doc), "fresh tab");
    expect(getCard(c.doc, note)?.body).toBe("B's offline note");
  });

  it("syncs fresh-id detach to another tab without closing either peer", async () => {
    const s = await startTempSync(cleanups, "stash-detach-sync-", {
      resolveItem: (id) => (id === "kit" ? ({ id, kind: "design-kit" } as never) : null),
    });
    const a = await syncedPeer(s.port, "detach1");
    const b = await syncedPeer(s.port, "detach1");

    const kitId = ops.placeItem(a.doc, { itemId: "kit", itemKind: "design-kit", x: 0, y: 0, width: 320, height: 240, parts: ["palette", "prompt"] }, LOCAL);
    ops.explode(a.doc, kitId, LOCAL);
    await until(() => nodeSummary(b.doc).length === 3, "exploded parts on tab B");
    const palette = nodeSummary(a.doc).find((n) => n.part === "palette")!;

    const copy = ops.detach(a.doc, palette.id, LOCAL);
    expect(copy).not.toBe(palette.id);
    await until(() => nodeSummary(b.doc).some((n) => n.id === copy), "detached copy on tab B");
    await flushed(a.provider);

    expect(nodeSummary(b.doc)).toEqual(nodeSummary(a.doc));
    expect(nodeSummary(b.doc).find((n) => n.id === copy)).toMatchObject({ part: "palette", parentId: null, detachedFrom: kitId });
    expect(nodeSummary(b.doc).some((n) => n.id === palette.id)).toBe(false);
    expect([...a.closed, ...b.closed]).toEqual([]);
  });
});
