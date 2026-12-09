import { fixtureStore } from "./fixture-store";
/** Write targets never resolve into the read-only data home (2026-12-07 review). Uses temp folders only. */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { WritePathError, assertOutsideDataHome, dataHome, defaultStorePath, storeMediaHome } from "../src/config";
import { Store } from "../src/store";

const dir = mkdtempSync(join(tmpdir(), "stash-config-"));
const home = join(dir, "library-data");
mkdirSync(home);
symlinkSync(home, join(dir, "link-to-home"));
const saved = { home: process.env.STASH_DATA_HOME, db: process.env.STASH_DB, media: process.env.STASH_STORE_MEDIA };

afterEach(() => {
  for (const [k, v] of [["STASH_DATA_HOME", saved.home], ["STASH_DB", saved.db], ["STASH_STORE_MEDIA", saved.media]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("dataHome", () => {
  it("defaults to the current machine user's project folder and honours the environment override", () => {
    delete process.env.STASH_DATA_HOME;
    expect(dataHome()).toBe(join(homedir(), "projects", "clones", "stash-library-data"));
    process.env.STASH_DATA_HOME = home;
    expect(dataHome()).toBe(home);
  });
});

describe("assertOutsideDataHome", () => {
  it("refuses paths inside the data home, through symlinks and for files that do not exist yet", () => {
    process.env.STASH_DATA_HOME = home;
    expect(() => assertOutsideDataHome(join(home, "stash.db"), "x")).toThrow(WritePathError);
    expect(() => assertOutsideDataHome(join(home, "new", "deep", "canvas.db"), "x")).toThrow(WritePathError);
    expect(() => assertOutsideDataHome(join(dir, "link-to-home", "store"), "x")).toThrow(WritePathError);
    expect(() => assertOutsideDataHome(home, "x")).toThrow(WritePathError);
    expect(assertOutsideDataHome(join(dir, "data", "stash.db"), "x")).toBe(join(dir, "data", "stash.db"));
    expect(() => assertOutsideDataHome(join(dir, "library-data-2", "a.db"), "x")).not.toThrow();
  });

  it("guards STASH_DB, STASH_STORE_MEDIA and an explicit Store path", () => {
    process.env.STASH_DATA_HOME = home;
    process.env.STASH_DB = join(home, "stash.db");
    process.env.STASH_STORE_MEDIA = join(dir, "link-to-home", "store");
    expect(() => defaultStorePath()).toThrow(WritePathError);
    expect(() => storeMediaHome()).toThrow(WritePathError);
    expect(() => fixtureStore(join(home, "x.db"))).toThrow(WritePathError);
  });
});
