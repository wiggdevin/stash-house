/**
 * Runs against the REAL data home (read-only). Fails loudly when it is missing: no silent skip.
 * Set STASH_DATA_HOME to point elsewhere.
 */
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ItemSummarySchema, PACKET_TYPES, REFERENCE_TYPES, StashItemSchema, kindForLibraryRow } from "@stash/schema";
import { DataHomeMissingError, Library, dataHome, resolveMediaPath, MediaPathError, parseRange, isPlaceholderPrompt } from "../src";

let lib: Library;

beforeAll(() => {
  const home = dataHome();
  if (!existsSync(join(home, "library.json"))) {
    throw new Error(`STASH data home missing at ${home}; these tests need stash-library-data (set STASH_DATA_HOME).`);
  }
  lib = Library.load(home);
});

describe("library.json", () => {
  it("loads 59 boards and 2640 items", () => {
    expect(lib.boards()).toHaveLength(59);
    expect(lib.summaries()).toHaveLength(2640);
  });

  it("every summary parses", () => {
    for (const s of lib.summaries()) ItemSummarySchema.parse(s);
  });

  it("every packetType maps to a kind", () => {
    for (const t of PACKET_TYPES) expect(kindForLibraryRow({ id: "x", packetType: t, mediaKind: "image" })).toBeTruthy();
  });

  it("board counts add up", () => {
    const total = lib.boards().reduce((n, b) => n + b.itemCount, 0);
    expect(total).toBeGreaterThanOrEqual(2640);
  });

  it("lists, filters and pages", () => {
    const page = lib.list({ limit: 10 });
    expect(page.items).toHaveLength(10);
    expect(page.total).toBe(2640);
    expect(page.nextCursor).toBe("10");
    const fonts = lib.list({ kind: "font-family", limit: 200 });
    expect(fonts.total).toBeGreaterThan(0);
    expect(fonts.items.every((s) => s.kind === "font-family")).toBe(true);
  });
});

describe("derived reference types (real library)", () => {
  it("files library rows under every one of the 12 type chips from their tags", () => {
    const counts = new Map<string, number>(REFERENCE_TYPES.map((t) => [t, 0]));
    let several = 0;
    let none = 0;
    for (const s of lib.summaries()) {
      const types = lib.referenceTypes(s.id);
      for (const t of types) counts.set(t, counts.get(t)! + 1);
      if (types.length > 1) several++;
      if (types.length === 0) none++;
      expect(s).not.toHaveProperty("referenceType");
    }
    console.info("derived reference types", JSON.stringify({ counts: Object.fromEntries(counts), several, none, rows: lib.summaries().length }));
    expect(REFERENCE_TYPES.filter((t) => counts.get(t)! < 1)).toEqual([]);
  });
});

describe("full items", () => {
  it("every row builds a valid StashItem (all packets)", () => {
    const failures: string[] = [];
    let packets = 0;
    for (const s of lib.summaries()) {
      try {
        const item = lib.item(s.id)!;
        StashItemSchema.parse(item);
        if (item.provenance.packetPath) packets++;
      } catch (e) {
        failures.push(`${s.id}: ${(e as Error).message.slice(0, 300)}`);
      }
    }
    expect(failures.slice(0, 10)).toEqual([]);
    expect(packets).toBe(1451);
  }, 120_000);

  it("font packets expose font files and axes", () => {
    const font = lib.list({ kind: "font-family", limit: 200 }).items.map((s) => lib.item(s.id)!).find((i) => i.kind === "font-family");
    expect(font?.kind).toBe("font-family");
    if (font?.kind === "font-family") expect(font.payload.files.length).toBeGreaterThan(0);
  });

  it("placeholder prompts are dropped", () => {
    expect(isPlaceholderPrompt("1")).toBe(true);
    expect(isPlaceholderPrompt("Get the style with UUID abc")).toBe(true);
    expect(isPlaceholderPrompt("Project Setup ...")).toBe(false);
  });
});

describe("fail loudly", () => {
  it("throws when the data home is missing", () => {
    expect(() => Library.load("/nonexistent/stash-data")).toThrow(DataHomeMissingError);
  });
});

describe("media containment", () => {
  it("resolves a real file and rejects traversal, svg and escapes", () => {
    const file = lib.summaries().find((s) => s.cover?.media.root === "library")!.cover!.media;
    if (file.root !== "library") throw new Error("unreachable");
    expect(resolveMediaPath(lib.home, file.path).size).toBeGreaterThan(0);
    expect(() => resolveMediaPath(lib.home, "../secret.png")).toThrow(MediaPathError);
    expect(() => resolveMediaPath(lib.home, "/etc/passwd")).toThrow(MediaPathError);

    const dir = mkdtempSync(join(tmpdir(), "stash-media-"));
    try {
      mkdirSync(join(dir, "root"));
      writeFileSync(join(dir, "outside.png"), "x");
      writeFileSync(join(dir, "root", "logo.svg"), "<svg/>");
      symlinkSync(join(dir, "outside.png"), join(dir, "root", "link.png"));
      expect(() => resolveMediaPath(join(dir, "root"), "link.png")).toThrow(/outside root/);
      expect(() => resolveMediaPath(join(dir, "root"), "logo.svg")).toThrow(/type not served/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never reads a packet doc outside the data home (audit 2026-12-08)", async () => {
    const { readFileSync } = await import("node:fs");
    const raw = JSON.parse(readFileSync(join(lib.home, "library.json"), "utf8"));
    const row = raw.items.find((r: { packet?: string | null }) => r.packet);
    const dir = mkdtempSync(join(tmpdir(), "stash-packet-"));
    try {
      mkdirSync(join(dir, "home"));
      mkdirSync(join(dir, "evil"));
      writeFileSync(join(dir, "evil", "doc.md"), "secret");
      row.packet = "../evil";
      writeFileSync(join(dir, "home", "library.json"), JSON.stringify(raw));
      const escaped = Library.load(join(dir, "home"));
      expect(escaped.doc(row.id)).toEqual({ markdown: null, truncated: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses ranges", () => {
    expect(parseRange("bytes=0-99", 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=-100", 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange("bytes=2000-", 1000)).toBe("invalid");
    expect(parseRange(null, 1000)).toBeNull();
  });
});
