import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUserItem } from "@stash/data";
import { afterAll, describe, expect, it, vi } from "vitest";
import { listItems, ownWorkBoardIds, similarItems } from "@/library/server/catalog";
import { fixtureStore } from "../fixture-store";

// An empty reference library: these tests are about the stored items only.
const home = mkdtempSync(join(tmpdir(), "my-work-"));
writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.stubEnv("STASH_DATA_HOME", home);
afterAll(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

const link = (title: string) => buildUserItem({ kind: "link", title, payload: { url: `https://example.com/${title}` } } as Parameters<typeof buildUserItem>[0]);
const saved = (title: string) => {
  const item = link(title);
  return { ...item, provenance: { ...item.provenance, source: "extension" } };
};
const ids = (store: ReturnType<typeof fixtureStore>, work?: "hide") => listItems({ work, limit: 60, q: "mywork" }, store).items.map((i) => i.id);

describe("hiding our own work", () => {
  it("leaves out what was made here only when asked", () => {
    const store = fixtureStore(), mine = link("mywork-run"), other = saved("mywork-ref");
    store.putItem(mine);
    store.putItem(other);
    expect(ids(store)).toEqual(expect.arrayContaining([mine.id, other.id]));
    expect(ids(store, "hide")).toContain(other.id);
    expect(ids(store, "hide")).not.toContain(mine.id);
  });

  it("marks a board only when it holds nothing but our own work", () => {
    const store = fixtureStore(), a = link("a"), b = link("b"), c = saved("c"), d = saved("d");
    for (const item of [a, b, c, d]) store.putItem(item);
    const work = store.createBoard({ title: "Runs" }), mixed = store.createBoard({ title: "Mixed" }), empty = store.createBoard({ title: "Empty" });
    store.addSaves(work.id, [a.id, b.id]);
    store.addSaves(mixed.id, [a.id, b.id, d.id]);
    const hidden = ownWorkBoardIds(store);
    expect([hidden.has(work.id), hidden.has(mixed.id), hidden.has(empty.id)]).toEqual([true, false, false]);
  });

  it("keeps a parent whose sub-board holds references", () => {
    const store = fixtureStore(), mine = link("p-mine"), ref = saved("p-ref");
    store.putItem(mine);
    store.putItem(ref);
    const parent = store.createBoard({ title: "Client" }), child = store.createBoard({ title: "Refs", parentId: parent.id });
    store.addSaves(parent.id, [mine.id]);
    store.addSaves(child.id, [ref.id]);
    expect(ownWorkBoardIds(store).has(parent.id)).toBe(false);
  });

  it("hides on the plain listing, not on a board, and in similar items when asked", () => {
    const store = fixtureStore(), mine = link("s-mine"), ref = saved("s-ref"), seed = saved("s-seed");
    const board = store.createBoard({ title: "Held" });
    for (const item of [mine, ref, seed]) store.putItem({ ...item, tags: ["paper"] });
    store.addSaves(board.id, [mine.id, ref.id, seed.id]);
    const all = (query: Parameters<typeof listItems>[0]) => listItems(query, store).items.map((i) => i.id);
    expect(all({ work: "hide", limit: 60 })).not.toContain(mine.id);
    expect(all({ work: "hide", board: board.id, limit: 60 })).toContain(mine.id);
    const similar = (hideOwnWork: boolean) => similarItems(seed.id, 30, store, { hideOwnWork })!.items.map((i) => i.id);
    expect(similar(false)).toContain(mine.id);
    expect(similar(true)).toEqual([ref.id]);
  });
});
