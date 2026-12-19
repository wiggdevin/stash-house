import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REFERENCE_TYPES, RightsSchema, StashItemSchema } from "@stash/schema";
import { Library, REFERENCE_TYPE_TAGS, deriveReferenceTypes, mimeFor } from "../src";
import { tempDirs } from "./fixture-store";

const temps = tempDirs();
afterEach(() => temps.clean());

describe("mimeFor", () => {
  it("serves brand-kit text files as text and never raw SVG", () => {
    expect(mimeFor("makes/m_x/DESIGN.md")).toBe("text/markdown; charset=utf-8");
    expect(mimeFor("makes/m_x/tokens.css")).toBe("text/plain; charset=utf-8");
    expect(mimeFor("logo.svg")).toBeNull();
  });
});

describe("legacy library rights", () => {
  const row = { id: "legacy-image", source: "example", boards: [], title: "Legacy image", tags: [], kind: "image", file: null, remote: "https://example.com/image.png", poster: null, width: 100, height: 100, sourceUrl: "https://example.com", commercial: true };
  const writeLib = (item: Record<string, unknown>) => {
    const home = temps.make("stash-legacy-"), file = join(home, "library.json"), raw = JSON.stringify({ version: 1, generated: "2026-11-29T12:23:16Z", boards: [], items: [item] });
    writeFileSync(file, raw);
    return { home, file, raw };
  };

  it("defaults missing rights restrictively and preserves valid explicit rights", () => {
    const { home, file, raw } = writeLib(row), lib = Library.load(home);
    expect(lib.summary(row.id)?.commercialUse).toBe(false);
    const item = StashItemSchema.parse(lib.item(row.id));
    expect(item.commercialReference).toBe(true);
    expect(item.rights).toMatchObject({ educationalUse: false, commercialUse: false, redistribution: false, basis: "unreviewed" });
    expect(readFileSync(file, "utf8")).toBe(raw);

    const rights = RightsSchema.parse({ use: "open-licence", educationalUse: true, commercialUse: true, redistribution: true, licence: "CC0", attribution: "Synthetic fixture", note: "Explicit rights", basis: "fixture", setAt: "2026-11-29" });
    const lib2 = Library.load(writeLib({ ...row, rights }).home);
    expect(lib2.summary(row.id)?.commercialUse).toBe(true);
    expect(lib2.item(row.id)?.rights).toEqual(rights);
  });

  it.each([null, {}, { commercialUse: "true" }])("rejects invalid provided rights (%j)", (rights) => {
    expect(() => Library.load(writeLib({ ...row, rights }).home)).toThrow();
  });
});

describe("reference-type tags", () => {
  it("is normalized, unique, covers all 12 types, derives cleanly, and leaves synthetic library.json untouched", () => {
    const known = new Set<string>(REFERENCE_TYPES), seen = new Set<string>();
    for (const [tag, types] of REFERENCE_TYPE_TAGS) {
      expect(tag).toBe(tag.trim().toLowerCase());
      expect(tag.length).toBeGreaterThan(0);
      expect(seen.has(tag), `dup ${tag}`).toBe(false);
      seen.add(tag);
      expect(types.length).toBeGreaterThan(0);
      expect(new Set(types).size).toBe(types.length);
      for (const t of types) expect(known.has(t)).toBe(true);
    }
    const covered = new Set(REFERENCE_TYPE_TAGS.flatMap(([, types]) => types));
    expect([...REFERENCE_TYPES].filter((t) => !covered.has(t))).toEqual([]);
    for (const tag of ["black", "dark", "bold-color", "minimal", "saas", "type:logo", "logos", "my logo", "webby"]) expect(deriveReferenceTypes([tag])).toEqual([]);
    expect(deriveReferenceTypes(["wordmark"])).toEqual(["logo"]);
    expect(deriveReferenceTypes(["print", "logo", "wordmark", "3d"])).toEqual(["logo", "3d", "print"]);
    expect(deriveReferenceTypes(["animated logo"])).toEqual(["logo", "motion"]);
    expect(deriveReferenceTypes(["Logo", "  TYPOGRAPHY "])).toEqual(["logo", "typography"]);

    const home = temps.make("stash-reftypes-");
    const r = (id: string, tags: string[]) => ({ id, source: "fixture", boards: [], title: id, tags, kind: "image", file: `${id}.png`, remote: null, poster: null, width: 1, height: 1, sourceUrl: `https://example.test/${id}` });
    const text = JSON.stringify({ version: 1, generated: "fixture", boards: [], items: [r("none", ["dark"]), r("one", ["Logo"]), r("several", ["poster", "typography", "3D"])] });
    writeFileSync(join(home, "library.json"), text);
    const before = statSync(join(home, "library.json")).mtimeMs, lib = Library.load(home);
    expect([lib.referenceTypes("none"), lib.referenceTypes("one"), lib.referenceTypes("several"), lib.referenceTypes("unknown")]).toEqual([[], ["logo"], ["typography", "3d", "print"], []]);
    for (const s of lib.summaries()) expect(s).not.toHaveProperty("referenceType");
    expect(lib.item("one")).not.toHaveProperty("referenceType");
    expect(readFileSync(join(home, "library.json"), "utf8")).toBe(text);
    expect(statSync(join(home, "library.json")).mtimeMs).toBe(before);
  });
});
