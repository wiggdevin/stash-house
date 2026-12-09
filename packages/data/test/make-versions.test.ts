import { fixtureStore } from "./fixture-store";
/** Site versions: one row per rev, written with the rev bump; a stale rev changes nothing. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { addMakeVersion, commitMakeVersion, getMakeVersion, listMakeVersions } from "../src/make-versions";
import { MakeRevConflict, MakeStore } from "../src/makes";
import { Store } from "../src/store";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "stash-versions-"));
  dirs.push(dir);
  const store = fixtureStore(join(dir, "stash.db"));
  store.registerCanvas("c1","Fixture");
  const make = new MakeStore(store).ensure({ canvasId: "c1", frameId: "f1", makeType: "site", title: "Site" });
  return { store, make };
}

describe("make versions", () => {
  it("bumps the rev and adds the version row together, newest first", () => {
    const { store, make } = setup();
    const a = commitMakeVersion(store, { makeId: make.id, expectRev: 0, kind: "build", json: (rev) => ({ rev, note: "Built" }), patch: { spec: { title: "x" }, madeFrom: [{ itemId: "i1", part: null, role: "media" }] } });
    expect(a.rev).toBe(1);
    expect(a.spec).toEqual({ title: "x" });
    expect(a.madeFrom).toHaveLength(1);
    commitMakeVersion(store, { makeId: make.id, expectRev: 1, kind: "edit", json: (rev) => ({ rev }) });
    expect(listMakeVersions(store, make.id).map((v) => [v.rev, v.kind])).toEqual([[2, "edit"], [1, "build"]]);
    expect(getMakeVersion(store, make.id, 1)?.json).toEqual({ rev: 1, note: "Built" });
    expect(new MakeStore(store).get(make.id)?.spec).toEqual({ title: "x" });
  });

  it("refuses a stale rev and writes nothing", () => {
    const { store, make } = setup();
    commitMakeVersion(store, { makeId: make.id, expectRev: 0, kind: "build", json: () => ({}) });
    expect(() => commitMakeVersion(store, { makeId: make.id, expectRev: 0, kind: "edit", json: () => ({}) })).toThrow(MakeRevConflict);
    expect(listMakeVersions(store, make.id)).toHaveLength(1);
    expect(new MakeStore(store).get(make.id)?.rev).toBe(1);
  });

  it("a duplicate rev row rolls the bump back", () => {
    const { store, make } = setup();
    addMakeVersion(store, make.id, 1, "build", {});
    expect(() => commitMakeVersion(store, { makeId: make.id, expectRev: 0, kind: "build", json: () => ({}) })).toThrow();
    expect(new MakeStore(store).get(make.id)?.rev).toBe(0);
  });
});
