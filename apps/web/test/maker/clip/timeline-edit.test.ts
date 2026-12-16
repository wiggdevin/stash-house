/** Clip panel pure edits (Maker-E): every result still parses, limits are refused with a reason, the clock is right. */
import { CLIP_LIMITS, ClipTimelineSchema, clipLayout, type ClipTimeline, type LayerNode } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as E from "@/maker/clip/timeline-edit";
import { timeline } from "./fixtures";

const ok = (r: E.Edit): ClipTimeline => {
  if ("refused" in r) throw new Error(r.refused);
  return ClipTimelineSchema.parse(r.timeline);
};
const frame = { width: 1079, height: 1347, background: null };

describe("clip timeline edits", () => {
  it("scales an oversized frame down to the clip's 3840 px edge, keeping its shape (audit 2026-12-09 #145)", () => {
    const t = ok(E.newTimeline({ width: 8192, height: 4096, background: null }, [{ itemId: "u_a", kind: "image" }]));
    expect([t.width, t.height]).toEqual([3840, 1920]);
  });

  it("starts a timeline at an even frame size with a cut first and fades after", () => {
    const t = ok(E.newTimeline(frame, [{ itemId: "u_a", kind: "image" }, { itemId: "u_b", kind: "video" }]));
    expect([t.width, t.height, t.fps, t.background]).toEqual([1080, 1348, 30, E.CLIP_BACKGROUND]);
    expect(t.segments.map((s) => [s.id, s.transition, s.durationS])).toEqual([["s1", "cut", E.DEFAULT_IMAGE_S], ["s2", "fade", E.DEFAULT_VIDEO_S]]);
  });

  it("reads frame layers back to front and keeps video trims", () => {
    const layer = (p: Partial<LayerNode>) => ({ itemId: "u_x", part: null, mediaKind: "image", ...p }) as LayerNode;
    const segs = E.segmentsFromLayers([layer({}), layer({ mediaKind: "video", trimIn: 0.5, trimOut: 3.5 }), layer({ mediaKind: "video" })]);
    expect(segs.map((s) => [s.kind, s.inS, s.durationS])).toEqual([["image", 0, 2], ["video", 0.5, 3], ["video", 0, 3]]);
  });

  it("refuses segments past the clip limits", () => {
    const full = ok(E.newTimeline(frame, Array.from({ length: CLIP_LIMITS.maxClips }, (_, i) => ({ itemId: `u_${i}`, durationS: 1 }))));
    expect(E.appendSegments(full, [{ itemId: "u_z" }])).toEqual({ refused: expect.stringContaining(`${CLIP_LIMITS.maxClips}`) });
    const long = ok(E.newTimeline(frame, [{ itemId: "u_a", durationS: CLIP_LIMITS.maxDurationS }]));
    expect(long.segments[0]!.durationS).toBe(CLIP_LIMITS.maxDurationS);
    expect("refused" in E.appendSegments(long, [{ itemId: "u_b" }])).toBe(true);
    expect("refused" in E.appendSegments(long, [])).toBe(true);
  });

  it("clamps durations and in points, and keeps the first segment a cut after a move", () => {
    const t = timeline(3);
    expect(E.updateSegment(t, "s2", { durationS: 999 }).segments[1]!.durationS).toBe(CLIP_LIMITS.maxDurationS - 4);
    expect(E.updateSegment(t, "s2", { durationS: 0 }).segments[1]!.durationS).toBeGreaterThan(0);
    expect(E.updateSegment(t, "s2", { inS: -3 }).segments[1]!.inS).toBe(0);
    const moved = E.moveSegment(t, "s2", -1);
    expect(moved.segments.map((s) => [s.id, s.transition])).toEqual([["s2", "cut"], ["s1", "cut"], ["s3", "fade"]]);
    expect(E.moveSegment(t, "s1", -1)).toBe(t);
    ClipTimelineSchema.parse(moved);
  });

  it("never removes the last segment, and duplicates in place", () => {
    expect(E.removeSegment(timeline(1), "s1")).toEqual({ refused: expect.any(String) });
    const dup = ok(E.duplicateSegment(timeline(2), "s1"));
    expect(dup.segments.map((s) => s.id)).toEqual(["s1", "s3", "s2"]);
    expect(dup.segments[1]!.itemId).toBe(dup.segments[0]!.itemId);
  });

  it("adds overlays inside the clip and trims them when the clip gets shorter", () => {
    const t = ok(E.addOverlay(timeline(2), 99, "Hi"));
    const total = E.totalSeconds(t);
    const o = t.overlays[0]!;
    expect(o.endS).toBeLessThanOrEqual(total);
    expect(o.startS).toBeLessThan(o.endS);
    expect(o.fontSize).toBe(Math.round(1080 * 0.06));
    const blank = E.updateOverlay(t, o.id, { text: "  " });
    expect(blank.overlays[0]!.text).toBe("Hi");
    const shorter = ok(E.removeSegment(t, "s2"));
    expect(shorter.overlays.every((x) => x.endS <= E.totalSeconds(shorter))).toBe(true);
  });

  it("refuses overlays past the limit", () => {
    let t = timeline(2);
    for (let i = 0; i < CLIP_LIMITS.maxOverlays; i++) t = ok(E.addOverlay(t, 0));
    expect("refused" in E.addOverlay(t, 0)).toBe(true);
  });

  it("shows the incoming segment and the outgoing one during a crossfade", () => {
    const t = timeline(2);
    const s2 = clipLayout(t).segments[1]!;
    expect(s2.fadeS).toBeGreaterThan(0);
    const mid = E.clockAt(t, s2.startS + s2.fadeS / 2);
    expect(mid.index).toBe(1);
    expect(mid.mix).toBeGreaterThan(0);
    expect(mid.mix).toBeLessThan(1);
    expect(mid.under?.index).toBe(0);
    const first = E.clockAt(t, 0.5);
    expect([first.index, first.mix, first.under, first.sourceS]).toEqual([0, 1, null, 0.5]);
    expect(E.clockAt(t, 999).index).toBe(1);
    expect(E.formatTime(64.25)).toBe("1:04.3");
  });
});

describe("clip length stays within the 60 s limit after float sums (audit 2026-12-15)", () => {
  const withLengths = (lengths: number[]): ClipTimeline => {
    const t = timeline(lengths.length);
    return { ...t, segments: t.segments.map((s, i) => ({ ...s, durationS: lengths[i]! })) };
  };
  const parses = (t: ClipTimeline) => expect(ClipTimelineSchema.safeParse(t).success).toBe(true);

  it("appendSegments fills to the limit without rounding past it (timeline-edit.ts:91)", () => {
    // 4.19 + 8.71 + 30 = 42.900000000000006, so the room left is 17.099999999999994.
    parses(ok(E.appendSegments(withLengths([4.19, 8.71, 30]), [{ itemId: "u_z", durationS: 20 }])));
    parses(ok(E.appendSegments(withLengths([4.19, 8.71, 30]), [{ itemId: "u_z", durationS: 17.1 }])));
    // Duplicating the 30 s segment fills the room left the same way.
    parses(ok(E.duplicateSegment(withLengths([4.19, 8.71, 30]), "s3")));
    // An agent-made 3-decimal length leaves room 17.095: rounding to the nearest 0.01 would give 17.1 (60.005 s).
    parses(ok(E.appendSegments(withLengths([12.905, 30]), [{ itemId: "u_z", durationS: 20 }])));
  });

  it("updateSegment clamps a Length of 60 so the summed clip still parses (timeline-edit.ts:104)", () => {
    const t = E.updateSegment(withLengths([8.3, 24.1, 2]), "s3", { durationS: 60 });
    parses(t);
    expect(t.segments[2]!.durationS).toBeGreaterThanOrEqual(27.59);
  });

  it("a reorder whose float sum passes 60 still parses", () => {
    // 0.2 + 0.2 + 59.6 <= 60, but 0.2 + 59.6 + 0.2 = 60.00000000000001.
    parses(E.moveSegment(withLengths([0.2, 0.2, 59.6]), "s2", 1));
  });
});
