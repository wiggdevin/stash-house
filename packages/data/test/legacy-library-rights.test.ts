import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RightsSchema, StashItemSchema } from "@stash/schema";
import { Library } from "../src";

const row = {
  id: "legacy-image",
  source: "example",
  boards: [],
  title: "Legacy image",
  tags: [],
  kind: "image",
  file: null,
  remote: "https://example.com/image.png",
  poster: null,
  width: 100,
  height: 100,
  sourceUrl: "https://example.com",
  commercial: true,
};

let home: string;
let file: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "stash-legacy-"));
  file = join(home, "library.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function writeLibrary(item: Record<string, unknown>) {
  const raw = JSON.stringify({ version: 1, generated: "2026-11-29T12:23:16Z", boards: [], items: [item] });
  writeFileSync(file, raw);
  return raw;
}

describe("legacy library rights", () => {
  it("loads a row without rights without granting usage or changing the source", () => {
    const raw = writeLibrary(row);
    const lib = Library.load(home);
    expect(lib.summary(row.id)?.commercialUse).toBe(false);
    const item = StashItemSchema.parse(lib.item(row.id));
    expect(item.commercialReference).toBe(true);
    expect(item.rights).toMatchObject({
      educationalUse: false,
      commercialUse: false,
      redistribution: false,
      basis: "unreviewed",
    });
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it("preserves a valid explicit rights block", () => {
    const rights = RightsSchema.parse({
      use: "open-licence",
      educationalUse: true,
      commercialUse: true,
      redistribution: true,
      licence: "CC0",
      attribution: "Synthetic fixture",
      note: "Explicit rights",
      basis: "fixture",
      setAt: "2026-11-29",
    });
    writeLibrary({ ...row, rights });
    const lib = Library.load(home);
    expect(lib.summary(row.id)?.commercialUse).toBe(true);
    expect(lib.item(row.id)?.rights).toEqual(rights);
  });

  it.each([null, {}, { commercialUse: "true" }])("rejects invalid provided rights (%j)", (rights) => {
    writeLibrary({ ...row, rights });
    expect(() => Library.load(home)).toThrow();
  });
});
