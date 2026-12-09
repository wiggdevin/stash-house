/** Motion preview (M1): intents against a real Y doc, preset targets, the render fingerprint and the player clock. */
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, setLocked } from "@stash/doc";
import type { NativeNode } from "@stash/schema";
import { poseAt } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { encodeStateAsUpdate } from "yjs";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { motionIntents, presetTargets } from "@/maker/motion/intents";
import { MotionPlayer } from "@/maker/motion/player";

function seed() {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, LOCAL);
  const bg = addText(doc, { frameId, text: "", width: 640, height: 360, name: "Background" }, LOCAL);
  const a = addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, LOCAL);
  const b = addText(doc, { frameId, text: "Subline", width: 400, height: 40, y: 120 }, LOCAL);
  const kids = () => frameChildren(doc, frameId);
  const node = (id: string) => kids().find((n) => n.id === id)!;
  return { doc, frameId, bg, a, b, kids, node };
}

describe("motion intents", () => {
  it("applies a preset to every node in one undo step and names it without ids", () => {
    const s = seed();
    let tx = 0;
    s.doc.on("afterTransaction", (t) => t.origin === LOCAL && tx++);
    const r = motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a, s.b], stagger: 0.1 }, { doc: s.doc, frameId: s.frameId });
    expect(r).toEqual({ ok: true, status: "Fade up on 2 layers" });
    expect(tx).toBe(1);
    expect(s.node(s.a).anim?.length).toBeGreaterThan(0);
    expect(s.node(s.b).anim?.length).toBeGreaterThan(0);
  });

  it("refuses a stagger that pushes a later layer past the step start cap, and changes nothing (3z B3)", () => {
    const s = seed();
    const ids = [s.a, s.b];
    for (let i = 0; i < 8; i++) ids.push(addText(s.doc, { frameId: s.frameId, text: `Row ${i}`, width: 200, height: 30, y: 160 + i * 20 }, LOCAL));
    const before = encodeStateAsUpdate(s.doc);
    const r = motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: ids, stagger: 2 }, { doc: s.doc, frameId: s.frameId });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/stagger/i);
    expect(Buffer.from(encodeStateAsUpdate(s.doc)).equals(Buffer.from(before))).toBe(true);
  });

  it("refuses a locked layer and writes nothing", () => {
    const s = seed();
    setLocked(s.doc, [s.b], true, LOCAL);
    const r = motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a, s.b] }, { doc: s.doc, frameId: s.frameId });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/is locked/);
    expect(s.node(s.a).anim ?? null).toBeNull();
  });

  it("sets timing within the limits and refuses outside them", () => {
    const s = seed();
    expect(motionIntents["motion.setTiming"]({ durationS: 2, fps: 24 }, { doc: s.doc, frameId: s.frameId }).ok).toBe(true);
    expect(getFrame(s.doc, s.frameId)).toMatchObject({ durationS: 2, fps: 24 });
    expect(motionIntents["motion.setTiming"]({ fps: 60 }, { doc: s.doc, frameId: s.frameId }).ok).toBe(false);
  });

  it("edits one step's duration and clears a node", () => {
    const s = seed();
    motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a] }, { doc: s.doc, frameId: s.frameId });
    const steps = s.node(s.a).anim!.map((x) => ({ ...x, dur: 0.9 }));
    expect(motionIntents["motion.setSteps"]({ nodeId: s.a, steps }, { doc: s.doc, frameId: s.frameId }).ok).toBe(true);
    expect(s.node(s.a).anim!.every((x) => x.dur === 0.9)).toBe(true);
    expect(motionIntents["motion.clearNode"]({ nodeId: s.a }, { doc: s.doc, frameId: s.frameId }).ok).toBe(true);
    expect(s.node(s.a).anim ?? null).toBeNull();
  });

  it("refuses a frame that is not a motion frame", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", width: 400, height: 400, x: 0, y: 0 }, LOCAL);
    const r = motionIntents["motion.setTiming"]({ durationS: 2 }, { doc, frameId });
    expect(r).toEqual({ ok: false, reason: "Select a motion frame first." });
  });
});

describe("presetTargets", () => {
  it("uses the selection, else every unlocked non-background node top to bottom", () => {
    const s = seed();
    const frame = getFrame(s.doc, s.frameId)!;
    expect(presetTargets(frame, s.kids(), [s.b]).map((n) => n.id)).toEqual([s.b]);
    expect(presetTargets(frame, s.kids(), []).map((n) => n.id)).toEqual([s.a, s.b]);
  });
});

describe("motionFingerprint", () => {
  it("ignores where the frame sits, and changes with steps and timing", () => {
    const s = seed();
    const frame = getFrame(s.doc, s.frameId)!;
    const fp = motionFingerprint(frame, s.kids());
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
    const moved = { ...frame, left: frame.left + 500, top: frame.top - 80 };
    const movedKids = s.kids().map((n) => ({ ...n, left: n.left + 500, top: n.top - 80 }));
    expect(motionFingerprint(moved, movedKids)).toBe(fp);
    expect(motionFingerprint({ ...frame, durationS: 3 }, s.kids())).not.toBe(fp);
    motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a] }, { doc: s.doc, frameId: s.frameId });
    expect(motionFingerprint(frame, s.kids())).not.toBe(fp);
  });
});

describe("MotionPlayer", () => {
  /** A stand-in for motion's animate: records the options and lets the test drive onUpdate. */
  function fakeClock() {
    const made: { opts: any; time: number; playing: boolean; stopped: boolean }[] = [];
    const clock = ((_from: number, _to: number, opts: any) => {
      const c = { opts, time: 0, playing: false, stopped: false };
      made.push(c);
      return {
        get time() {
          return c.time;
        },
        set time(v: number) {
          c.time = v;
        },
        play: () => (c.playing = true),
        pause: () => (c.playing = false),
        stop: () => (c.stopped = true),
      };
    }) as never;
    return { clock, made };
  }
  const anim: NativeNode["anim"] = [{ prop: "opacity", from: 0, to: 1, t: 0, dur: 1, ease: "linear" }];

  it("writes the pose of poseAt onto a bound wrapper on each tick and seek", () => {
    const { clock, made } = fakeClock();
    const p = new MotionPlayer(clock, () => false);
    p.open("c", "f", 5);
    const el = document.createElement("div");
    p.bind("n", el, { anim });
    made[0]!.opts.onUpdate(0.25);
    expect(Number(el.style.opacity)).toBeCloseTo(poseAt(anim, 0.25).opacity, 3);
    p.seek(0.6);
    expect(made[0]!.time).toBe(0.6);
    expect(Number(el.style.opacity)).toBeCloseTo(0.6, 3);
    p.seek(99);
    expect(p.time).toBe(5);
  });

  it("does not play under reduced motion, and rebuilds the clock with repeat on loop", () => {
    const { clock, made } = fakeClock();
    const reduced = new MotionPlayer(clock, () => true);
    reduced.open("c", "f", 5);
    reduced.play();
    expect(reduced.state?.playing).toBe(false);
    const p = new MotionPlayer(clock, () => false);
    p.open("c", "f", 5);
    p.play();
    expect(p.state?.playing).toBe(true);
    p.setLoop(true);
    expect(made.at(-1)!.opts.repeat).toBe(Infinity);
    expect(p.state).toMatchObject({ loop: true, playing: true });
    p.close();
    expect(p.state).toBeNull();
  });
});
