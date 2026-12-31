import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUserItem } from "@stash/data";
import { describe, expect, it, vi } from "vitest";
import { listItems, ownWorkBoardIds } from "@/library/server/catalog";
import { fixtureStore } from "../fixture-store";

// An empty reference library: these tests are about the stored items only.
const home = mkdtempSync(join(tmpdir(), "my-work-"));
writeFileSync(join(home, "library.json"), JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [] }));
vi.stubEnv("STASH_DATA_HOME", home);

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

  it("marks a board only when more than half of it is our own work", () => {
    const store = fixtureStore(), a = link("a"), b = link("b"), c = saved("c"), d = saved("d");
    for (const item of [a, b, c, d]) store.putItem(item);
    const work = store.createBoard({ title: "Runs" }), mixed = store.createBoard({ title: "Mixed" }), empty = store.createBoard({ title: "Empty" });
    store.addSaves(work.id, [a.id, b.id, c.id]);
    store.addSaves(mixed.id, [a.id, d.id]);
    const hidden = ownWorkBoardIds(store);
    expect([hidden.has(work.id), hidden.has(mixed.id), hidden.has(empty.id)]).toEqual([true, false, false]);
  });
});
