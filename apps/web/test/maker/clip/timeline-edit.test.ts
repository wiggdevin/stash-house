import { ClipTimelineSchema, CLIP_LIMITS, clipLayout, type ClipTimeline, type LayerNode } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as E from "@/maker/clip/timeline-edit";
import { timeline } from "./fixtures";

const ok = (r: E.Edit): ClipTimeline => { if ("refused" in r) throw new Error(r.refused); return ClipTimelineSchema.parse(r.timeline); };
const frame = { width: 1079, height: 1347, background: null };
const withLengths = (lengths: number[]): ClipTimeline => ({ ...timeline(lengths.length), segments: timeline(lengths.length).segments.map((s, i) => ({ ...s, durationS: lengths[i]! })) });
const parses = (t: ClipTimeline) => expect(ClipTimelineSchema.safeParse(t).success).toBe(true);

describe("clip timeline edits", () => {
  it("builds even/capped timelines, reads layer trims, enforces limits, clamps, moves and duplicates", () => {
    const big = ok(E.newTimeline({ width: 8192, height: 4096, background: null }, [{ itemId: "u_a", kind: "image" }]));
    expect([big.width, big.height]).toEqual([3840, 1920]);
    const t = ok(E.newTimeline(frame, [{ itemId: "u_a", kind: "image" }, { itemId: "u_b", kind: "video" }]));
    expect([t.width, t.height, t.fps, t.background]).toEqual([1080, 1348, 30, E.CLIP_BACKGROUND]);
    expect(t.segments.map((s) => [s.id, s.transition, s.durationS])).toEqual([["s1", "cut", E.DEFAULT_IMAGE_S], ["s2", "fade", E.DEFAULT_VIDEO_S]]);

    const layer = (p: Partial<LayerNode>) => ({ itemId: "u_x", part: null, mediaKind: "image", ...p }) as LayerNode;
    expect(E.segmentsFromLayers([layer({}), layer({ mediaKind: "video", trimIn: 0.5, trimOut: 3.5 }), layer({ mediaKind: "video" })]).map((s) => [s.kind, s.inS, s.durationS])).toEqual([["image", 0, 2], ["video", 0.5, 3], ["video", 0, 3]]);

    const full = ok(E.newTimeline(frame, Array.from({ length: CLIP_LIMITS.maxClips }, (_, i) => ({ itemId: `u_${i}`, durationS: 1 }))));
    expect(E.appendSegments(full, [{ itemId: "u_z" }])).toEqual({ refused: expect.stringContaining(`${CLIP_LIMITS.maxClips}`) });
    const long = ok(E.newTimeline(frame, [{ itemId: "u_a", durationS: CLIP_LIMITS.maxDurationS }]));
    expect(["refused" in E.appendSegments(long, [{ itemId: "u_b" }]), "refused" in E.appendSegments(long, [])]).toEqual([true, true]);

    const t3 = timeline(3);
    expect([E.updateSegment(t3, "s2", { durationS: 999 }).segments[1]!.durationS, E.updateSegment(t3, "s2", { durationS: 0 }).segments[1]!.durationS > 0, E.updateSegment(t3, "s2", { inS: -3 }).segments[1]!.inS, E.updateSegment(timeline(1), "s1", { inS: 40_000 }).segments[0]!.inS]).toEqual([CLIP_LIMITS.maxDurationS - 4, true, 0, 36_000]);
    const moved = E.moveSegment(t3, "s2", -1);
    expect([moved.segments.map((s) => [s.id, s.transition]), E.moveSegment(t3, "s1", -1)]).toEqual([[["s2", "cut"], ["s1", "cut"], ["s3", "fade"]], t3]);
    parses(moved);
    expect(E.removeSegment(timeline(1), "s1")).toEqual({ refused: expect.any(String) });
    const dup = ok(E.duplicateSegment(timeline(2), "s1"));
    expect([dup.segments.map((s) => s.id), dup.segments[1]!.itemId]).toEqual([["s1", "s3", "s2"], dup.segments[0]!.itemId]);
  });

  it("manages overlays, end-of-clip captions, limits, float duration sums, and preview clock", () => {
    const t = ok(E.addOverlay(timeline(2), 99, "Hi"));
    const o = t.overlays[0]!;
    expect([o.endS <= E.totalSeconds(t), o.fontSize, E.updateOverlay(t, o.id, { text: "  " }).overlays[0]!.text]).toEqual([true, Math.round(1080 * 0.06), "Hi"]);
    const shorter = ok(E.removeSegment(t, "s2"));
    expect(shorter.overlays.every((x) => x.endS <= E.totalSeconds(shorter))).toBe(true);

    const ov = (startS: number, endS: number, durationS = 2) => ({ ...withLengths([durationS]), overlays: [{ id: "o1", text: "End", startS, endS, fontItemId: null, fontSize: 48, color: "#fdfdfd", position: "bottom" as const }] });
    expect(ClipTimelineSchema.parse(E.updateSegment(ov(1.96, 2), "s1", { fit: "contain" })).overlays.map((x) => [x.startS, x.endS])).toEqual([[1.96, 2]]);
    expect(ClipTimelineSchema.parse(E.updateSegment(ov(1.98, 2.004, 2.004), "s1", { fit: "contain" })).overlays.map((x) => [x.startS, x.endS])).toEqual([[1.98, 2.004]]);
    expect(ClipTimelineSchema.parse(E.updateSegment(ov(0.98, 1.8), "s1", { durationS: 1 })).overlays).toEqual([]);
    expect(ClipTimelineSchema.parse(E.updateSegment(ov(0.98, 1.8), "s1", { durationS: 1.5 })).overlays.map((x) => [x.startS, x.endS])).toEqual([[0.98, 1.5]]);

    let maxed = timeline(2);
    for (let i = 0; i < CLIP_LIMITS.maxOverlays; i++) maxed = ok(E.addOverlay(maxed, 0));
    expect("refused" in E.addOverlay(maxed, 0)).toBe(true);

    for (const r of [E.appendSegments(withLengths([4.19, 8.71, 30]), [{ itemId: "u_z", durationS: 20 }]), E.appendSegments(withLengths([4.19, 8.71, 30]), [{ itemId: "u_z", durationS: 17.1 }]), E.duplicateSegment(withLengths([4.19, 8.71, 30]), "s3"), E.appendSegments(withLengths([12.905, 30]), [{ itemId: "u_z", durationS: 20 }])]) parses(ok(r));
    const clamped = E.updateSegment(withLengths([8.3, 24.1, 2]), "s3", { durationS: 60 });
    parses(clamped); expect(clamped.segments[2]!.durationS).toBeGreaterThanOrEqual(27.59);
    parses(E.moveSegment(withLengths([0.2, 0.2, 59.6]), "s2", 1));

    const t2 = timeline(2); const s2 = clipLayout(t2).segments[1]!;
    const mid = E.clockAt(t2, s2.startS + s2.fadeS / 2); const first = E.clockAt(t2, 0.5);
    expect([mid.index, mid.under?.index, mid.mix > 0 && mid.mix < 1, first.index, first.mix, first.under, first.sourceS, E.clockAt(t2, 999).index, E.formatTime(64.25)]).toEqual([1, 0, true, 0, 1, null, 0.5, 1, "1:04.3"]);
  });
});
