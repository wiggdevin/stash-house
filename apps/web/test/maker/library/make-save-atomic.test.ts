import { getIdentityStore } from "@stash/data";
// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Save-back is all or nothing (audit 2026-12-09 #80): a failure after the files were written leaves no item, no save
 * row, no changed make and no stray file. The store transaction API is tested at the bottom.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCanvasDoc, createFrame, frameChildren, getFrame, addText } from "@stash/doc";
import type { Make } from "@stash/schema";

const dir = mkdtempSync(join(tmpdir(), "stash-save-atomic-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { getStore, MakeStore, runInTransaction } = await import("@stash/data");
const { saveMake } = await import("@/library/server/export/make-save");

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const render = async () => ({ bytes: PNG, contentType: "image/png", blocked: [] });
let snap: { frame: NonNullable<ReturnType<typeof getFrame>>; children: ReturnType<typeof frameChildren> };
const store = () => getStore(fixtureScope());

beforeAll(() => {
  fixtureScope("cv1");
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", width: 600, height: 400, x: 0, y: 0, background: "#F4EFE6" }, "local-user");
  addText(doc, { frameId, x: 10, y: 10, width: 200, height: 40, text: "Hi" }, "local-user");
  snap = { frame: getFrame(doc, frameId)!, children: frameChildren(doc, frameId) };
});
afterAll(() => {
  getStore(fixtureScope()).close();
  rmSync(dir, { recursive: true, force: true });
});

const deps = () => ({ render, read: async () => snap as never, link: async () => undefined, lookup: () => null });
const filesIn = (makeId: string): string[] => {
  const root = join(dir, "store", "workspaces", "personal", "makes", makeId);
  return existsSync(root) ? readdirSync(root, { recursive: true }).map(String).sort() : [];
};
const view = (m: Make) => ({ status: m.status, itemId: m.itemId, rev: m.rev, title: m.title, outputs: m.outputs, madeFrom: m.madeFrom });

describe("saveMake is atomic", () => {
  it("a failure while saving to a board leaves no item, no save row, no changed make and no stray file", async () => {
    const makes = new MakeStore(store());
    const make = makes.ensure({ canvasId: "cv1", frameId: snap.frame.id, makeType: "ad", title: "Spring ad" });
    const board = store().createBoard({ title: "Ads" });
    const itemsBefore = store().listItems().length;
    const makeBefore = view(makes.get(make.id)!);
    const filesBefore = filesIn(make.id);
    const spy = vi.spyOn(store(), "addSaves").mockImplementation(() => {
      throw new Error("forced failure after the item and the make were written");
    });
    try {
      await expect(saveMake(fixtureScope(), make, { boardIds: [board.id] }, "http://127.0.0.1:5342", deps())).rejects.toThrow(/forced failure/);
    } finally {
      spy.mockRestore();
    }
    expect(store().listItems()).toHaveLength(itemsBefore);
    expect(store().listSaves(board.id)).toEqual([]);
    expect(view(makes.get(make.id)!)).toEqual(makeBefore);
    expect(filesIn(make.id)).toEqual(filesBefore);
    expect(makes.madeItemIds()).toEqual([]);
  });

  it("a failure inside the transaction after putItem rolls the item back too", async () => {
    const makes = new MakeStore(store());
    const make = makes.ensure({ canvasId: "cv1", frameId: snap.frame.id, makeType: "ad", title: "Spring ad" });
    const spy = vi.spyOn(makes, "update");
    spy.mockImplementation((id, patch, opts) => {
      if (patch.status === "saved") throw new Error("forced failure at the make update");
      return MakeStore.prototype.update.call(makes, id, patch, opts);
    });
    try {
      await expect(saveMake(fixtureScope(), make, {}, "http://127.0.0.1:5342", { ...deps(), makes })).rejects.toThrow(/make update/);
    } finally {
      spy.mockRestore();
    }
    expect(store().listItems()).toHaveLength(0);
    expect(filesIn(make.id)).toEqual([]);
    expect(makes.get(make.id)!.outputs).toEqual([]);
    expect(makes.get(make.id)!.rev).toBe(0);
  });

  it("a good save still lands the item, the make link, the board save and keeps its export", async () => {
    const makes = new MakeStore(store());
    const make = makes.ensure({ canvasId: "cv1", frameId: snap.frame.id, makeType: "ad", title: "Spring ad" });
    const board = store().createBoard({ title: "Ads 2" });
    const out = await saveMake(fixtureScope(), make, { boardIds: [board.id] }, "http://127.0.0.1:5342", deps());
    expect(out.make).toMatchObject({ status: "saved", itemId: out.item.id });
    expect(store().getItem(out.item.id)).not.toBeNull();
    expect(store().listSaves(board.id).map((s) => s.itemId)).toEqual([out.item.id]);
    expect(filesIn(make.id).filter((f) => f.endsWith(".png"))).toHaveLength(1);
  });
});

describe("store transactions", () => {
  it("commit together, roll back together, and nest with savepoints", () => {
    const s = store();
    const board = s.createBoard({ title: "Tx" });
    expect(() =>
      s.transaction(() => {
        s.addSaves(board.id, ["i_1"]);
        s.addSaves(board.id, ["i_2"]);
        throw new Error("outer fails");
      }),
    ).toThrow(/outer fails/);
    expect(s.listSaves(board.id)).toEqual([]);
    s.transaction(() => {
      s.addSaves(board.id, ["i_1"]);
      expect(() =>
        s.transaction(() => {
          s.addSaves(board.id, ["i_2"]);
          throw new Error("inner fails");
        }),
      ).toThrow(/inner fails/);
    });
    expect(s.listSaves(board.id).map((x) => x.itemId)).toEqual(["i_1"]);
  });

  it("refuses an async callback", () => {
    expect(() => runInTransaction(getIdentityStore().db, (() => Promise.resolve(1)) as never)).toThrow(/synchronous/);
    store().transaction(() => undefined);
  });
});
