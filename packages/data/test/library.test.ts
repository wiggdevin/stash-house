import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ItemSummarySchema, PACKET_TYPES, REFERENCE_TYPES, StashItemSchema, kindForLibraryRow } from "@stash/schema";
import { DataHomeMissingError, Library, MediaPathError, dataHome, isPlaceholderPrompt, parseRange, resolveMediaPath } from "../src";
import { tempDirs } from "./fixture-store";

const temps = tempDirs();
let lib: Library;

beforeAll(() => {
  const home = dataHome();
  if (!existsSync(join(home, "library.json"))) throw new Error(`STASH data home missing at ${home}; set STASH_DATA_HOME.`);
  lib = Library.load(home);
});
afterEach(() => temps.clean());

describe("real library.json, packets & media containment", () => {
  it("loads 59 boards, 2640 valid summaries, derived types, paging, and fail-loud missing home", () => {
    expect([lib.boards().length, lib.summaries().length]).toEqual([59, 2640]);
    for (const s of lib.summaries()) ItemSummarySchema.parse(s);
    for (const t of PACKET_TYPES) expect(kindForLibraryRow({ id: "x", packetType: t, mediaKind: "image" })).toBeTruthy();
    expect(lib.boards().reduce((n, b) => n + b.itemCount, 0)).toBeGreaterThanOrEqual(2640);

    const page = lib.list({ limit: 10 }), fonts = lib.list({ kind: "font-family", limit: 200 });
    expect([page.items.length, page.total, page.nextCursor]).toEqual([10, 2640, "10"]);
    expect(fonts.total).toBeGreaterThan(0);
    expect(fonts.items.every((s) => s.kind === "font-family")).toBe(true);

    const counts = new Map<string, number>(REFERENCE_TYPES.map((t) => [t, 0]));
    for (const s of lib.summaries()) {
      for (const t of lib.referenceTypes(s.id)) counts.set(t, counts.get(t)! + 1);
      expect(s).not.toHaveProperty("referenceType");
    }
    expect(REFERENCE_TYPES.filter((t) => counts.get(t)! < 1)).toEqual([]);
    expect([isPlaceholderPrompt("1"), isPlaceholderPrompt("Get the style with UUID abc"), isPlaceholderPrompt("Project Setup ...")]).toEqual([true, true, false]);
    expect(() => Library.load("/nonexistent/stash-data")).toThrow(DataHomeMissingError);
  });

  it("builds every StashItem across all 1451 packets including fonts", () => {
    const failures: string[] = [];
    let packets = 0;
    for (const s of lib.summaries()) {
      try {
        const item = lib.item(s.id)!;
        StashItemSchema.parse(item);
        if (item.provenance.packetPath) packets++;
      } catch (e) { failures.push(`${s.id}: ${(e as Error).message.slice(0, 300)}`); }
    }
    expect([failures.slice(0, 10), packets]).toEqual([[], 1451]);
    const font = lib.list({ kind: "font-family", limit: 200 }).items.map((s) => lib.item(s.id)!).find((i) => i.kind === "font-family");
    expect(font?.kind === "font-family" && font.payload.files.length > 0).toBe(true);
  }, 120_000);

  it("enforces media/doc containment and parses byte ranges", () => {
    const file = lib.summaries().find((s) => s.cover?.media.root === "library")!.cover!.media;
    if (file.root !== "library") throw new Error("unreachable");
    expect(resolveMediaPath(lib.home, file.path).size).toBeGreaterThan(0);
    expect(() => resolveMediaPath(lib.home, "../secret.png")).toThrow(MediaPathError);
    expect(() => resolveMediaPath(lib.home, "/etc/passwd")).toThrow(MediaPathError);

    const dir = temps.make("stash-media-");
    mkdirSync(join(dir, "root")); writeFileSync(join(dir, "outside.png"), "x"); writeFileSync(join(dir, "root", "logo.svg"), "<svg/>");
    symlinkSync(join(dir, "outside.png"), join(dir, "root", "link.png"));
    expect(() => resolveMediaPath(join(dir, "root"), "link.png")).toThrow(/outside root/);
    expect(() => resolveMediaPath(join(dir, "root"), "logo.svg")).toThrow(/type not served/);

    const raw = JSON.parse(readFileSync(join(lib.home, "library.json"), "utf8"));
    const row = raw.items.find((r: { packet?: string | null }) => r.packet);
    const pDir = temps.make("stash-packet-");
    mkdirSync(join(pDir, "home")); mkdirSync(join(pDir, "evil")); writeFileSync(join(pDir, "evil", "doc.md"), "secret");
    row.packet = "../evil"; writeFileSync(join(pDir, "home", "library.json"), JSON.stringify(raw));
    expect(Library.load(join(pDir, "home")).doc(row.id)).toEqual({ markdown: null, truncated: false });

    expect([parseRange("bytes=0-99", 1000), parseRange("bytes=-100", 1000), parseRange("bytes=2000-", 1000), parseRange(null, 1000)])
      .toEqual([{ start: 0, end: 99 }, { start: 900, end: 999 }, "invalid", null]);
  });
});
