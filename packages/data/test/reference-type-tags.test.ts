import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { REFERENCE_TYPES } from "@stash/schema";
import { Library, REFERENCE_TYPE_TAGS, deriveReferenceTypes } from "../src";

describe("tag to reference-type table", () => {
  it("has lower-case trimmed tags, no duplicate tag, and only the 12 known types", () => {
    const known = new Set<string>(REFERENCE_TYPES);
    const seen = new Set<string>();
    for (const [tag, types] of REFERENCE_TYPE_TAGS) {
      expect(tag, tag).toBe(tag.trim().toLowerCase());
      expect(tag.length, tag).toBeGreaterThan(0);
      expect(seen.has(tag), `duplicate tag ${tag}`).toBe(false);
      seen.add(tag);
      expect(types.length, tag).toBeGreaterThan(0);
      expect(new Set(types).size, `duplicate type in ${tag}`).toBe(types.length);
      for (const t of types) expect(known.has(t), `${tag} -> ${t}`).toBe(true);
    }
  });

  it("files every one of the 12 types from at least one tag", () => {
    const covered = new Set(REFERENCE_TYPE_TAGS.flatMap(([, types]) => types));
    expect([...REFERENCE_TYPES].filter((t) => !covered.has(t))).toEqual([]);
  });

  it("keeps mood, colour and prefixed tags out", () => {
    for (const tag of ["black", "dark", "bold-color", "minimal", "saas", "type:logo"]) expect(deriveReferenceTypes([tag]), tag).toEqual([]);
  });
});

describe("deriveReferenceTypes", () => {
  it("gives none, one or several types, in REFERENCE_TYPES order, once each", () => {
    expect(deriveReferenceTypes([])).toEqual([]);
    expect(deriveReferenceTypes(["dark", "warm"])).toEqual([]);
    expect(deriveReferenceTypes(["wordmark"])).toEqual(["logo"]);
    expect(deriveReferenceTypes(["print", "logo", "wordmark", "3d"])).toEqual(["logo", "3d", "print"]);
    expect(deriveReferenceTypes(["animated logo"])).toEqual(["logo", "motion"]);
  });

  it("matches a tag whatever its case and outer spaces, but never a part of a tag", () => {
    expect(deriveReferenceTypes(["Logo"])).toEqual(["logo"]);
    expect(deriveReferenceTypes(["  TYPOGRAPHY "])).toEqual(["typography"]);
    expect(deriveReferenceTypes(["logos", "my logo", "webby"])).toEqual([]);
  });
});

describe("Library derived types (synthetic library, read-only)", () => {
  const home = mkdtempSync(join(tmpdir(), "stash-reftypes-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const row = (id: string, tags: string[]) => ({
    id, source: "fixture", boards: [], title: `Fixture ${id}`, tags, kind: "image", file: `${id}.png`, remote: null,
    poster: null, width: 1, height: 1, sourceUrl: "https://example.test/" + id,
  });
  const text = JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [
    row("none", ["dark"]), row("one", ["Logo"]), row("several", ["poster", "typography", "3D"]),
  ] });
  writeFileSync(join(home, "library.json"), text);
  const before = statSync(join(home, "library.json")).mtimeMs;

  it("derives at load and keeps summaries and library.json unchanged", () => {
    const lib = Library.load(home);
    expect(lib.referenceTypes("none")).toEqual([]);
    expect(lib.referenceTypes("one")).toEqual(["logo"]);
    expect(lib.referenceTypes("several")).toEqual(["typography", "3d", "print"]);
    expect(lib.referenceTypes("unknown-id")).toEqual([]);
    for (const s of lib.summaries()) expect(s).not.toHaveProperty("referenceType");
    expect(lib.item("one")).not.toHaveProperty("referenceType");
    expect(readFileSync(join(home, "library.json"), "utf8")).toBe(text);
    expect(statSync(join(home, "library.json")).mtimeMs).toBe(before);
  });
});
