/** Motion intents, audit wave 3 (2026-12-15): a locked motion frame takes no animation edits (neon-maker-media-r1-2). */
import { addText, createCanvasDoc, createFrame, frameChildren, LOCAL, setLocked } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { motionIntents } from "@/maker/motion/intents";

function seed() {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, LOCAL);
  const a = addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, LOCAL);
  const ctx = { doc, frameId };
  const anim = () => frameChildren(doc, frameId).find((n) => n.id === a)!.anim ?? null;
  return { doc, frameId, a, ctx, anim };
}

describe("motion intents on a locked frame (audit wave 3)", () => {
  it("refuses preset, steps and clear like setTiming does, and writes nothing", () => {
    const s = seed();
    expect(motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a] }, s.ctx).ok).toBe(true);
    const before = JSON.stringify(s.anim());
    setLocked(s.doc, [s.frameId], true, LOCAL);
    const steps = s.anim()!;
    for (const r of [
      motionIntents["motion.applyPreset"]({ preset: "scale-pop", nodeIds: [s.a] }, s.ctx),
      motionIntents["motion.setSteps"]({ nodeId: s.a, steps }, s.ctx),
      motionIntents["motion.clearNode"]({ nodeId: s.a }, s.ctx),
    ])
      expect(r).toEqual({ ok: false, reason: expect.stringMatching(/frame is locked/i) });
    expect(JSON.stringify(s.anim())).toBe(before);
  });
});
