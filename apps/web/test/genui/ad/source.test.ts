/** The ad library gate (slice 2B): one bare AdContactSheet call with checked literals, nothing else. */
import { describe, expect, it } from "vitest";
import { adLibraryId, adProgram, adSheetSource, adVersion, readAdSheet } from "@/genui/lib/ad/source";

const ok = 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])';

describe("ad library v1 gate", () => {
  it("has a stable id and version", () => {
    expect(adLibraryId).toBe("ad");
    expect(adVersion).toBe(1);
  });

  it("accepts one sheet and re-serialises it", () => {
    expect(adProgram(ok)).toBe('root = AdContactSheet("Quiet light", ["overlay","split","poster"])');
    expect(readAdSheet(ok)).toEqual({ headline: "Quiet light", templates: ["overlay", "split", "poster"] });
    expect(adProgram(adSheetSource('Say "hi" — 50% off', ["inset", "poster", "split"]))).toBe(adSheetSource('Say "hi" — 50% off', ["inset", "poster", "split"]));
  });

  it.each([
    ['root = Html("<img>")', "unknown component"],
    ['root = AdContactSheet("A", ["overlay", "split"])', "two templates"],
    ['root = AdContactSheet("A", ["overlay", "overlay", "split"])', "a repeated template"],
    ['root = AdContactSheet("A", ["overlay", "split", "carousel"])', "an unknown template"],
    ['root = AdContactSheet("", ["overlay", "split", "poster"])', "an empty headline"],
    ['root = AdContactSheet(" A", ["overlay", "split", "poster"])', "untrimmed text"],
    ['root = AdContactSheet("A\\nB", ["overlay", "split", "poster"])', "a control character"],
    ['root = AdContactSheet("A", ["overlay", "split", "poster"], "frame-1")', "an extra argument (no frame id in the source)"],
    ['root = AdContactSheet(@fetch(), ["overlay", "split", "poster"])', "an expression"],
    ['root = AdContactSheet("A", ["overlay", "split", "poster"])\nx = Query("url")', "a second statement"],
    [`root = AdContactSheet("${"A".repeat(201)}", ["overlay", "split", "poster"])`, "a long headline"],
    ['root = AdContactSheet("A", ["overlay", "split", "poster"])'.padEnd(1100, " "), "a long source"],
  ])("rejects %s (%s)", (source) => {
    expect(adProgram(source)).toBeNull();
    expect(readAdSheet(source)).toBeNull();
  });
});
