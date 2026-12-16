/** Clip timeline edits, audit wave 3 (2026-12-15): low findings on overlays at the clip's end and the source start bound. */
import { ClipTimelineSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import * as E from "@/maker/clip/timeline-edit";
import { timeline } from "./fixtures";

describe("clip timeline edits (audit wave 3)", () => {
  it("keeps an agent-made caption in the clip's last 50 ms when an unrelated segment edit runs (astra-maker-media-r1-1)", () => {
    const t = { ...timeline(1), overlays: [{ id: "o1", text: "End", startS: 1.96, endS: 2, fontItemId: null, fontSize: 48, color: "#fdfdfd", position: "bottom" as const }] };
    const next = ClipTimelineSchema.parse(E.updateSegment(t, "s1", { fit: "contain" }));
    expect(next.overlays.map((o) => [o.id, o.startS, o.endS])).toEqual([["o1", 1.96, 2]]);
  });

  it("keeps a caption that ends at the exact end of a clip whose length has more than 2 decimals (review round 1)", () => {
    const t = { ...timeline(1), overlays: [{ id: "o1", text: "End", startS: 1.98, endS: 2.004, fontItemId: null, fontSize: 48, color: "#fdfdfd", position: "bottom" as const }] };
    t.segments[0]!.durationS = 2.004;
    const next = ClipTimelineSchema.parse(E.updateSegment(t, "s1", { fit: "contain" }));
    expect(next.overlays.map((o) => [o.id, o.startS, o.endS])).toEqual([["o1", 1.98, 2.004]]);
  });

  it("still drops a caption that a shortened clip cuts to under 50 ms, and every result parses (astra-maker-media-r1-1)", () => {
    const t = { ...timeline(1), overlays: [{ id: "o1", text: "Cut", startS: 0.98, endS: 1.8, fontItemId: null, fontSize: 48, color: "#fdfdfd", position: "bottom" as const }] };
    expect(ClipTimelineSchema.parse(E.updateSegment(t, "s1", { durationS: 1 })).overlays).toEqual([]);
    const kept = ClipTimelineSchema.parse(E.updateSegment(t, "s1", { durationS: 1.5 }));
    expect(kept.overlays.map((o) => [o.startS, o.endS])).toEqual([[0.98, 1.5]]);
  });

  it("bounds 'Start in video' by the schema's 36,000 s, so the autosave does not fail (neon-maker-media-r1-10)", () => {
    const next = E.updateSegment(timeline(1), "s1", { inS: 40_000 });
    expect(next.segments[0]!.inS).toBe(36_000);
    expect(ClipTimelineSchema.safeParse(next).success).toBe(true);
  });
});
