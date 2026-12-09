import { describe, expect, it } from "vitest";
import type { Asset } from "@stash/schema";
import { bucketOf, hexToHsl, matchesColor } from "@/library/color-filter";
import { shortAge } from "@/library/format";
import { gridMetrics, pageMargin } from "@/library/masonry";
import { nameFromFile, partNamer } from "@/kinds/shared/assets";

describe("colour filter buckets", () => {
  it("parses short and long hex, rejects junk", () => {
    expect(hexToHsl("#fff")).toEqual({ h: 0, s: 0, l: 1 });
    expect(hexToHsl("000000")).toEqual({ h: 0, s: 0, l: 0 });
    expect(hexToHsl("blue")).toBeNull();
    expect(bucketOf("not a colour")).toBeNull();
  });

  it.each([
    ["#F97316", "orange"],
    ["#D580E8", "purple"],
    ["#87CEEB", "blue"],
    ["#FF0000", "red"],
    ["#FFD60A", "yellow"],
    ["#22C55E", "green"],
    ["#14B8A6", "teal"],
    ["#3E46FF", "blue"],
    ["#F91880", "pink"],
    ["#6B3E1F", "brown"],
    ["#FDFDFD", "white"],
    ["#7B7B7B", "gray"],
    ["#0E0E0E", "black"],
  ])("%s is %s", (hex, bucket) => {
    expect(bucketOf(hex)).toBe(bucket);
  });

  it("an item matches when any of its colours is in the bucket", () => {
    expect(matchesColor({ colors: ["#0E0E0E", "#F97316"] }, "orange")).toBe(true);
    expect(matchesColor({ colors: ["#0E0E0E", "#F97316"] }, "blue")).toBe(false);
    expect(matchesColor({ colors: [] }, "black")).toBe(false);
  });
});

describe("grid margin", () => {
  it("matches the Savee capture: 34px at 1440 (tiles 34..1407), 12px at 390", () => {
    expect(pageMargin(1440)).toBe(34);
    expect(pageMargin(390)).toBe(12);
    const m = gridMetrics({ width: 1440, height: 900 });
    expect(m.width).toBe(1372);
    expect(m.gapPx).toBeGreaterThanOrEqual(34);
    expect(m.gapPx).toBeLessThanOrEqual(37);
  });
});

describe("board age", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  it.each([
    ["2026-12-06T06:00:00Z", "6h"],
    ["2026-12-03T12:00:00Z", "3d"],
    ["2026-11-29T12:23:16Z", "6d"],
    ["2026-11-22T12:00:00Z", "2w"],
    ["2026-09-01T00:00:00Z", "3mo"],
    ["2024-12-01T00:00:00Z", "2y"],
  ])("%s -> %s", (iso, out) => {
    expect(shortAge(iso, now)).toBe(out);
  });
  it("returns null with no time", () => {
    expect(shortAge(null, now)).toBeNull();
    expect(shortAge("garbage", now)).toBeNull();
  });
});

describe("kit part names come from the data", () => {
  const asset = (label: string, path: string): Asset => ({
    label,
    role: "shot",
    kind: "image",
    media: { root: "library", path },
    poster: null,
    width: null,
    height: null,
    durationS: null,
    sourceUrl: null,
    chapterStart: null,
    tags: [],
  });
  const name = partNamer(
    [
      asset("Steel Coils — Product Photography", "p/a/20.mp4"),
      asset("Symbol — Symbol", "p/a/04.png"),
      asset("06-hero_shot.jpg", "p/a/06-hero_shot.jpg"),
      asset("", "p/a/07-signage.png"),
      asset("", ""),
    ],
    [{ name: "Inter" }],
  );
  it("uses labels, collapses a repeated label, falls back to the file name, then the index", () => {
    expect(name("assets[0]")).toBe("Steel Coils — Product Photography");
    expect(name("assets[1]")).toBe("Symbol");
    expect(name("assets[2]")).toBe("06 hero shot");
    expect(name("assets[3]")).toBe("07 signage");
    expect(name("assets[4]")).toBe("Asset 5");
    expect(name("assets[9]")).toBe("Asset 10");
    expect(name("typefaces[0]")).toBe("Inter");
    expect(name("palette")).toBe("Palette");
  });
  it("nameFromFile strips folders and extensions", () => {
    expect(nameFromFile("packets/x/brand-alleima/assets/00-cover.jpg")).toBe("00 cover");
    expect(nameFromFile("")).toBeNull();
  });
});
