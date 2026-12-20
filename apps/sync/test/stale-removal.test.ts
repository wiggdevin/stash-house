import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addCard, addCardRow, canvasDocName, createCanvasDoc, moveBy, ops, remove, setCardRow } from "@stash/doc";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { exactBaseMessage, STALE_REMOVAL_REASON, staleRemovalProblem, type SyncServerHandle } from "../src/server";
import { createHarness, pause, readStoredDoc, settled, setDefaultOrigins, until } from "./harness";

// A writer that asks for exact removals (?stash_exact=removals) has an update refused when it removes a node or group
// that a person already removed, or that holds an edit the writer never received. The person's change stays, and the
// writer's clock never reaches the server, so an undo record that relies on it restores nothing. Such a writer sends the
// state each removal was made on, a snapshot, right before it (exactBaseMessage); a removal without it is refused. The
// agent's canvas peer asks for exact restores, which checks its removals the same way and its other writes too.

setDefaultOrigins();
const h = createHarness();
afterEach(h.cleanup);
const U = "local-user" as const, A = "agent:remover" as const, EXACT = "?stash_exact=removals";
const left = (d: Y.Doc, id: string) => (d.getMap("artboards").get(id) as Y.Map<unknown> | undefined)?.get("left");
const liveDoc = (s: SyncServerHandle, name: string) => s.hocuspocus.documents.get(name) as unknown as Y.Doc;
const clockOf = (d: Y.Doc, client: number) => Y.decodeStateVector(Y.encodeStateVector(d)).get(client) ?? 0;
/** What one update does to `doc`: the update `edit` writes on a copy of it. */
function updateOf(doc: Y.Doc, edit: (d: Y.Doc) => void): Uint8Array {
  const copy = createCanvasDoc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  const out: Uint8Array[] = [];
  copy.on("update", (u: Uint8Array) => out.push(u));
  edit(copy);
  copy.destroy();
  return Y.mergeUpdates(out);
}
/** An exact writer's removal: the state it is made on goes first, then the removal, as the agent's peer sends them. */
function exactRemove(writer: { provider: HocuspocusProvider }, doc: Y.Doc, ids: string[]) {
  writer.provider.sendStateless(exactBaseMessage(Y.snapshot(doc)));
  remove(doc, ids, A);
}
/** Sends `base` right before the provider answers the server, so it goes ahead of a resumed sync step 2's unsent writes. */
function baseBeforeStepTwo(provider: HocuspocusProvider, base: Y.Snapshot) {
  const deliver = provider.onMessage.bind(provider);
  let sent = false;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (!sent) { sent = true; provider.sendStateless(exactBaseMessage(base)); } deliver(event); } });
}
/** Incoming messages wait until the returned release is called, as if the network held them. */
function holdIncoming(provider: HocuspocusProvider): () => void {
  const held: MessageEvent[] = [], deliver = provider.onMessage.bind(provider);
  let holding = true;
  Object.assign(provider, { onMessage: (event: MessageEvent) => { if (holding) held.push(event); else deliver(event); } });
  return () => { holding = false; for (const e of held.splice(0)) deliver(e); };
}

describe("staleRemovalProblem", () => {
  it("passes a removal of what the server holds, and updates that remove no canvas entry", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const card = addCard(doc, { cardKind: "checklist", title: "Card", x: 600, y: 0 }, U);
    addCardRow(doc, card, { text: "one" }, U);
    expect(staleRemovalProblem(doc, updateOf(doc, (d) => remove(d, [a, card], A)))).toBeNull();
    expect(staleRemovalProblem(doc, updateOf(doc, (d) => moveBy(d, [a], 10, 0, A)))).toBeNull();
    expect(staleRemovalProblem(doc, new Uint8Array([0, 0]))).toBeNull();
  });

  it("names a removal of a node a person removed first, of one a person moved, and of a card whose row a person changed", () => {
    const doc = createCanvasDoc();
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const b = ops.placeItem(doc, { itemId: "b", itemKind: "image", x: 600, y: 0 }, U);
    const card = addCard(doc, { cardKind: "checklist", title: "Card", x: 1200, y: 0 }, U);
    const row = addCardRow(doc, card, { text: "one" }, U);
    const stale = createCanvasDoc();
    Y.applyUpdate(stale, Y.encodeStateAsUpdate(doc));
    remove(doc, [a], U);
    moveBy(doc, [b], 100, 0, U);
    setCardRow(doc, card, row, { done: true }, U);
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => remove(d, [a], A)))).toBe(`artboards/${a} was already removed`);
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => remove(d, [b], A)))).toBe(`artboards/${b} changed at left`);
    expect(staleRemovalProblem(doc, updateOf(stale, (d) => remove(d, [card], A)))).toMatch(new RegExp(`^artboards/${card} changed at `));
  });
});

describe("sync server refuses an exact writer's stale removal", { timeout: 30_000 }, () => {
  it.each(["removed first", "moved from 0 to 100"] as const)("when a person's change reaches the server first (%s), the writer's removal is refused and the person's change stays", async (race) => {
    const s = await h.start(), canvasId = `stale-${race.split(" ")[0]}`, name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const a = ops.placeItem(person.doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => left(agent.doc, a) === 0 && settled(person.provider), "the node on both");

    const release = holdIncoming(agent.provider); // the person's change reaches the server, not yet the writer
    if (race === "removed first") remove(person.doc, [a], U);
    else moveBy(person.doc, [a], 100, 0, U);
    await until(() => settled(person.provider), "the person's change stored");
    const before = Y.encodeStateVector(liveDoc(s, name));

    exactRemove(agent, agent.doc, [a]); // the writer still sees the node as it was, and says so
    await pause(300);
    // nothing of the writer's update reached the server: not its deletion, not its clock
    expect(Y.encodeStateVector(liveDoc(s, name))).toEqual(before);
    expect(clockOf(liveDoc(s, name), agent.doc.clientID)).toBeLessThan(clockOf(agent.doc, agent.doc.clientID));
    release();
    await until(() => agent.closes.includes(STALE_REMOVAL_REASON), "the refusal at the writer");

    const kept = (d: Y.Doc) => (race === "removed first" ? ops.listItemNodes(d).length === 0 : left(d, a) === 100);
    expect(kept(liveDoc(s, name))).toBe(true);
    expect(readStoredDoc(s.db, name, kept)).toBe(true);
    await pause(200);
    expect(kept(person.doc)).toBe(true);
  });

  it("a browser's same stale removal is applied as before, and an exact writer's removal of what the server holds is stored", async () => {
    const s = await h.start(), canvasId = "stale-browser", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const a = ops.placeItem(person.doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const b = ops.placeItem(person.doc, { itemId: "b", itemKind: "image", x: 600, y: 0 }, U);
    const browser = await h.synced(s.port, canvasId);
    await until(() => ops.listItemNodes(browser.doc).length === 2, "both nodes in the second browser");
    const release = holdIncoming(browser.provider);
    remove(person.doc, [a], U);
    await until(() => settled(person.provider), "the removal stored");
    remove(browser.doc, [a], U);
    await until(() => clockOf(liveDoc(s, name), browser.doc.clientID) === clockOf(browser.doc, browser.doc.clientID), "the browser's update stored");
    release();
    expect(browser.closes).toEqual([]);

    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => ops.listItemNodes(agent.doc).length === 1, "the agent's copy");
    exactRemove(agent, agent.doc, [b]);
    await until(() => settled(agent.provider), "the agent's removal acknowledged");
    expect(agent.closes).toEqual([]);
    expect(readStoredDoc(s.db, name, (d) => ops.listItemNodes(d).length)).toBe(0);
  });

  it("checks a sync step 2 only for removals the server lacks: a writer that reconnects with a removal it already stored and an edit made offline, sending the state it made the edit on, is admitted", async () => {
    const s = await h.start(), canvasId = "stale-reconnect", name = canvasDocName("personal", canvasId);
    const doc = createCanvasDoc();
    const first = await h.synced(s.port, canvasId, { doc, query: EXACT });
    const a = ops.placeItem(doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, A);
    const b = ops.placeItem(doc, { itemId: "b", itemKind: "image", x: 600, y: 0 }, A);
    exactRemove(first, doc, [a]);
    await until(() => settled(first.provider), "the removal acknowledged");
    first.provider.destroy();
    const base = Y.snapshot(doc); // the state the offline edit is made on; a resumed step 2 needs it (lane 2, a0f53ab)
    moveBy(doc, [b], 50, 0, A); // offline: sync step 2 carries this and the whole delete set, a's removal included
    const again = h.connect(s.port, canvasId, { doc, query: EXACT });
    baseBeforeStepTwo(again.provider, base);
    await until(() => settled(again.provider) && left(liveDoc(s, name), b) === 650, "the offline edit stored");
    expect(again.closes).toEqual([]);
  });

  it("refuses an exact writer's removal sent without the state it was made on, stores nothing, and stores the same removal sent with it", async () => {
    const s = await h.start(), canvasId = "stale-no-base", name = canvasDocName("personal", canvasId);
    const person = await h.synced(s.port, canvasId);
    const a = ops.placeItem(person.doc, { itemId: "a", itemKind: "image", x: 0, y: 0 }, U);
    const agent = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => left(agent.doc, a) === 0 && settled(person.provider), "the node on both");
    const before = Y.encodeStateVector(liveDoc(s, name));

    remove(agent.doc, [a], A); // fresh, but sent without its base
    await until(() => agent.closes.includes(STALE_REMOVAL_REASON), "the refusal at the writer");
    expect(Y.encodeStateVector(liveDoc(s, name))).toEqual(before);
    expect(readStoredDoc(s.db, name, (d) => ops.listItemNodes(d).map((n) => n.id))).toEqual([a]);
    agent.provider.destroy(); // a refused writer reloads rather than resend

    const again = await h.synced(s.port, canvasId, { query: EXACT });
    await until(() => left(again.doc, a) === 0, "the node in the reloaded copy");
    exactRemove(again, again.doc, [a]);
    await until(() => settled(again.provider) && ops.listItemNodes(liveDoc(s, name)).length === 0, "the removal stored");
    expect(again.closes).toEqual([]);
    await pause(200);
    expect(ops.listItemNodes(person.doc)).toEqual([]);
  });

  it("admits stash_exact only as exactly removals, once, and never with an observer", async () => {
    const s = await h.start();
    for (const q of ["?stash_exact=", "?stash_exact=REMOVALS", "?stash_exact=removals&stash_exact=removals", "?stash_exact=removals&stash_access=observe"]) {
      const p = h.connect(s.port, "stale-admit", { query: q });
      await until(() => p.failed(), `refusal of ${q}`);
    }
    const ok = await h.synced(s.port, "stale-admit", { query: EXACT });
    expect(ok.failed()).toBe(false);
  });
});
