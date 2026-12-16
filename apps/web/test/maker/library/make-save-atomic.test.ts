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
import { timeline } from "../clip/fixtures";

const dir = mkdtempSync(join(tmpdir(), "stash-save-atomic-"));
process.env.STASH_DB = join(dir, "stash.db");
process.env.STASH_STORE_MEDIA = join(dir, "store");

const { addMakeVersion, getStore, MakeStore, runInTransaction } = await import("@stash/data");
const { exportMake } = await import("@/library/server/export/make-export");
const { MakeSaveError, saveMake } = await import("@/library/server/export/make-save");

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
const origin = "http://127.0.0.1:5810";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function newMake(makeType: "board" | "site" | "clip") {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType, width: 600, height: 400, x: 0, y: 0 }, "local-user");
  const makes = new MakeStore(store());
  const make = makes.ensure({ canvasId: "cv1", frameId, makeType, title: makeType });
  const read = async () => ({ frame: getFrame(doc, frameId)!, children: [] });
  return { make, makes, deps: { ...deps(), read, lookup: (id: string) => store().getItem(id) } };
}

function renderClip(make: Make, makes: InstanceType<typeof MakeStore>, clipTimeline = timeline(1)) {
  makes.update(make.id, { spec: { timeline: clipTimeline } }, { bumpRev: true });
  return makes.addOutput(make.id, { kind: "mp4", media: { root: "store", path: `makes/${make.id}/clip.mp4` }, width: 1920, height: 1080, bytes: 10 });
}

function buildSite(makes: InstanceType<typeof MakeStore>, make: Make, source: string): Make {
  const next = makes.update(make.id, { madeFrom: [{ itemId: source, part: null, role: "media" }] }, { bumpRev: true });
  const pages = [{ path: "/", title: "Home", file: "index.html" }, { path: "/about", title: "About", file: "about.html" }];
  addMakeVersion(store(), make.id, next.rev, "build", { rev: next.rev, kind: "build", createdAt: next.updatedAt, note: "Built 2 pages", pages, bytes: 10, fromRev: null, warnings: [] });
  return next;
}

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

describe("overlapping saves and exports", () => {
  it("keeps a completed frame export when the next site screenshot fails", async () => {
    const site = newMake("site");
    const built = buildSite(site.makes, site.make, "old-source");
    const secondShot = deferred();
    const finish = deferred();
    const saving = saveMake(fixtureScope(), built, {}, origin, {
      ...site.deps,
      render: async ({ url }) => {
        if (url.endsWith("about.html")) {
          secondShot.resolve();
          await finish.promise;
          throw new Error("second screenshot failed");
        }
        return render();
      },
    });
    const failed = expect(saving).rejects.toThrow("second screenshot failed");
    await secondShot.promise;
    const { output } = await exportMake(fixtureScope(), built, { format: "png", scale: 1 }, origin, site.deps);
    finish.resolve();
    await failed;

    expect(site.makes.get(built.id)?.outputs).toEqual([output]);
    expect(filesIn(built.id).filter((file) => file.endsWith(".png"))).toEqual([output.media.root === "store" && output.media.path.split("/").at(-1)]);
  });

  it("keeps the first revision and file when a standalone export overlaps a failed save", async () => {
    const board = newMake("board");
    const target = store().createBoard({ title: "Removed during export" });
    const started = deferred();
    const finish = deferred();
    const now = () => new Date("2026-12-11T20:00:00Z");
    const saving = saveMake(fixtureScope(), board.make, { boardIds: [target.id] }, origin, {
      ...board.deps,
      now,
      link: async () => {
        started.resolve();
        await finish.promise;
      },
    });
    const failed = expect(saving).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/unknown board/) });
    await started.promise;
    const { output } = await exportMake(fixtureScope(), board.make, { format: "png", scale: 1 }, origin, { ...board.deps, now });
    store().deleteBoard(target.id);
    finish.resolve();
    await failed;

    expect(board.makes.get(board.make.id)).toMatchObject({ rev: 1, outputs: [output], itemId: null });
    expect(filesIn(board.make.id).filter((file) => file.endsWith(".png"))).toEqual([output.media.root === "store" && output.media.path.split("/").at(-1)]);
  });

  it("overlapping first saves reuse one item on both requested boards", async () => {
    const board = newMake("board");
    const firstBoard = store().createBoard({ title: "First save" });
    const secondBoard = store().createBoard({ title: "Second save" });
    const before = store().listItems().length;
    const started = deferred();
    const finish = deferred();
    const now = () => new Date("2026-12-11T20:00:00Z");
    const second = saveMake(fixtureScope(), board.make, { boardIds: [secondBoard.id] }, origin, {
      ...board.deps,
      now,
      link: async () => {
        started.resolve();
        await finish.promise;
      },
    });
    await started.promise;
    const first = await saveMake(fixtureScope(), board.make, { boardIds: [firstBoard.id] }, origin, { ...board.deps, now });
    finish.resolve();
    const last = await second;

    expect(last.item.id).toBe(first.item.id);
    expect(store().listItems()).toHaveLength(before + 1);
    expect(board.makes.get(board.make.id)?.itemId).toBe(first.item.id);
    for (const { id } of [firstBoard, secondBoard]) expect(store().listSaves(id).map((save) => save.itemId)).toEqual([first.item.id]);
    expect(new Set(last.make.outputs.map((output) => output.media.root === "store" && output.media.path)).size).toBe(2);
    expect(filesIn(board.make.id).filter((file) => file.endsWith(".png"))).toHaveLength(2);
  });

  it("refuses stale site shots and preserves the newer build's sources", async () => {
    const site = newMake("site");
    const built = buildSite(site.makes, site.make, "old-source");
    const shots: string[] = [];
    const board = store().createBoard({ title: "Site saves" });
    let newer: Make | undefined;
    const saving = saveMake(fixtureScope(), built, { boardIds: [board.id] }, origin, {
      ...site.deps,
      render: async ({ url }) => {
        shots.push(url);
        if (shots.length === 1) newer = buildSite(site.makes, built, "new-source");
        return render();
      },
    });

    await expect(saving).rejects.toBeInstanceOf(MakeSaveError);
    await expect(saving).rejects.toMatchObject({ message: "This site changed while it was saving. Save again.", status: 409 });
    expect(shots).toEqual(["index.html", "about.html"].map((page) => `${origin}/makes/site/${built.id}/1/${page}`));
    expect(site.makes.get(built.id)).toEqual(newer);
    expect(filesIn(built.id).filter((file) => file.endsWith(".png"))).toEqual([]);
    expect(store().listSaves(board.id)).toEqual([]);

    const saved = await saveMake(fixtureScope(), newer!, { boardIds: [board.id] }, origin, site.deps);
    expect(saved.make.outputs.map((output) => output.rev)).toEqual([2, 2]);
    expect(saved.item.provenance.madeFrom).toEqual(newer?.madeFrom);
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

it.each(["edit the clip", "apply a recipe"])("refuses a clip save while another tab can %s", async (change) => {
  const { make, makes, deps: clipDeps } = newMake("clip");
  const rendered = renderClip(make, makes);
  const board = store().createBoard({ title: "Clip saves" });
  let updated: Make | undefined;
  const saving = saveMake(fixtureScope(), rendered, { boardIds: [board.id] }, origin, {
    ...clipDeps,
    poster: async () => {
      updated = makes.update(make.id, {
        spec: { timeline: { ...timeline(1), fps: 24 } },
        ...(change === "apply a recipe" ? { madeFrom: [{ itemId: "recipe", part: null, role: "recipe" }] } : {}),
      }, { bumpRev: true });
      return { poster: null, durationS: 2 };
    },
  });
  await expect(saving).rejects.toMatchObject({ status: 409, message: "This clip changed while it was saving. Save again." });
  expect(makes.get(make.id)).toEqual(updated);
  expect(store().listSaves(board.id)).toEqual([]);
});

it("drops replaced clip media and fonts and keeps the recipe on resave", async () => {
  const { make, makes, deps: clipDeps } = newMake("clip");
  const recipe = { itemId: "recipe", part: null, role: "recipe" as const };
  makes.update(make.id, { madeFrom: [recipe] });
  const original = timeline(1);
  const rendered = renderClip(make, makes, {
    ...original,
    overlays: [{ id: "caption", text: "Caption", startS: 0, endS: 1, fontItemId: "old-font", fontSize: 40, color: "#ffffff", position: "bottom" }],
  });
  const options = { ...clipDeps, poster: async () => ({ poster: null, durationS: 2 }) };
  const first = await saveMake(fixtureScope(), rendered, {}, origin, options);
  expect(first.item.provenance.madeFrom).toContainEqual({ itemId: "old-font", part: null, role: "font" });
  const next = renderClip(make, makes, { ...original, segments: [{ ...original.segments[0]!, itemId: "replacement" }] });
  const second = await saveMake(fixtureScope(), next, {}, origin, options);
  expect(second.item.id).toBe(first.item.id);
  expect(second.item.provenance.madeFrom).toEqual([recipe, { itemId: "replacement", part: null, role: "media" }]);
});
