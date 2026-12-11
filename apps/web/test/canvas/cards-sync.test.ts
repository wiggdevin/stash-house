// @vitest-environment node
/**
 * W3 cards slice 1: two tabs through a real apps/sync server (port 0, temp SQLite file). A note and a checklist made in
 * one tab show in the other; a tick in one tab and a new row in the other at the same time both survive; an agent's
 * edit reaches the person's tab; and the cards come back the same after a server restart (a reload).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { addCard, addCardRow, agentOrigin, canvasDocName, cardView, createCanvasDoc, getCard, listCards, LOCAL, setCardFields, setCardRow } from "@stash/doc";
import * as Y from "yjs";
import { cardRows } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureGrant, startTestSync } from "../../../sync/test/fixture";
import type { SyncServerHandle } from "../../../sync/src/server";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
async function start(dbPath: string): Promise<SyncServerHandle> {
  const s = await startTestSync({ dbPath });
  cleanups.push(() => s.stop());
  return s;
}
async function peer(port: number, canvasId: string, doc = createCanvasDoc(), closes: string[] = []): Promise<{ doc: Y.Doc; p: HocuspocusProvider }> {
  const p = new HocuspocusProvider({
    url: `ws://127.0.0.1:${port}`,
    name: canvasDocName("personal", canvasId),
    token: fixtureGrant(canvasId).token,
    document: doc,
    onClose: ({ event }) => void closes.push(`${event.code} ${event.reason}`),
  });
  cleanups.push(() => p.destroy());
  await until(() => p.isSynced, "initial sync");
  return { doc, p };
}
const flushed = (...ps: HocuspocusProvider[]) => until(() => ps.every((p) => p.isSynced && !p.hasUnsyncedChanges), "server ack");
const cardsJson = (d: Y.Doc) => JSON.stringify(listCards(d).map(cardView));

describe("note and checklist cards through apps/sync (two tabs)", () => {
  it("create, edit, a concurrent tick and add, an agent edit and a restart converge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-cards-sync-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "canvas.db");
    const server = await start(dbPath);
    const a = await peer(server.port, "cards1");
    const b = await peer(server.port, "cards1");

    // Tab A makes a note and a checklist; tab B sees both.
    const note = addCard(a.doc, { cardKind: "note", title: "Brief", body: "Line one", x: 0, y: 0 }, LOCAL);
    const list = addCard(a.doc, { cardKind: "checklist", title: "Todo", rows: [{ text: "First" }], x: 400, y: 0 }, LOCAL);
    await until(() => !!getCard(b.doc, note) && !!getCard(b.doc, list), "cards on tab B");
    expect(cardView(getCard(b.doc, note)!)).toMatchObject({ title: "Brief", body: "Line one" });

    // At the same time: A ticks the first row, B adds a second row. Both survive on both tabs.
    const first = cardView(getCard(a.doc, list)!).rows![0]!.id;
    setCardRow(a.doc, list, first, { done: true }, LOCAL);
    const second = addCardRow(b.doc, list, { text: "Second" }, LOCAL);
    await flushed(a.p, b.p);
    await until(() => cardsJson(a.doc) === cardsJson(b.doc), "converged rows");
    expect(cardView(getCard(a.doc, list)!).rows!.map((r) => [r.id, r.text, r.done])).toEqual([
      [first, "First", true],
      [second, "Second", false],
    ]);

    // The agent (running against tab B's doc) edits the note; the person's tab A sees it.
    setCardFields(b.doc, note, { body: "Line one\nFrom the agent" }, agentOrigin("dock"));
    await until(() => getCard(a.doc, note)?.body === "Line one\nFrom the agent", "agent edit on tab A");
    await flushed(a.p, b.p);
    const final = cardsJson(a.doc);

    // Restart the server: a fresh tab loads the same cards.
    a.p.destroy();
    b.p.destroy();
    await server.stop();
    const again = await start(dbPath);
    const c = await peer(again.port, "cards1");
    await until(() => listCards(c.doc).length === 2, "cards after restart");
    expect(cardsJson(c.doc)).toBe(final);
  }, 30000);

  it("two tabs adding at 99 rows: the offline tab's batch is not refused, its note edit survives, both show 101 rows and Add row is off", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stash-cards-cap-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const server = await start(join(dir, "canvas.db"));
    const a = await peer(server.port, "cards-cap");
    const list = addCard(a.doc, { cardKind: "checklist", rows: Array.from({ length: 99 }, (_, i) => ({ text: `row ${i}` })), x: 0, y: 0 }, LOCAL);
    const note = addCard(a.doc, { cardKind: "note", x: 600, y: 0 }, LOCAL);
    await flushed(a.p);

    // Tab B goes offline with the same state, adds a row and edits a different card (the note).
    const offline = createCanvasDoc();
    Y.applyUpdate(offline, Y.encodeStateAsUpdate(a.doc));
    addCardRow(offline, list, { text: "B's row" }, LOCAL);
    setCardFields(offline, note, { body: "B's offline note" }, LOCAL);
    // Online tab A takes row 100 meanwhile.
    addCardRow(a.doc, list, { text: "A's row" }, LOCAL);
    await flushed(a.p);

    // B reconnects: its batch is accepted whole (no 4400 close).
    const closes: string[] = [];
    const b = await peer(server.port, "cards-cap", offline, closes);
    await flushed(a.p, b.p);
    await until(() => cardsJson(a.doc) === cardsJson(b.doc), "converged after reconnect");
    expect(closes).toEqual([]);
    for (const d of [a.doc, b.doc]) {
      expect(cardRows(getCard(d, list)!)).toHaveLength(101);
      expect(cardRows(getCard(d, list)!).slice(99).map((r) => r.text).sort()).toEqual(["A's row", "B's row"]);
      expect(getCard(d, note)?.body).toBe("B's offline note");
      // Add row is off above the limit; every row still edits.
      expect(() => addCardRow(d, list, { text: "102" }, LOCAL)).toThrow(/already has 100 rows/);
    }
    setCardRow(b.doc, list, cardRows(getCard(b.doc, list)!)[100]!.id, { done: true }, LOCAL);
    await flushed(a.p, b.p);
    await until(() => cardRows(getCard(a.doc, list)!)[100]?.done === true, "tick past the limit on tab A");
    expect(closes).toEqual([]);

    // A fresh tab loads the same state from the server.
    const c = await peer(server.port, "cards-cap");
    await until(() => cardsJson(c.doc) === cardsJson(a.doc), "fresh tab");
    expect(getCard(c.doc, note)?.body).toBe("B's offline note");
  }, 30000);
});
