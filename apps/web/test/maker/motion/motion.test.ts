import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, moveBy, setLocked } from "@stash/doc";
import { poseAt, type NativeNode } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { encodeStateAsUpdate } from "yjs";
import { motionFingerprint, motionFingerprintMatches, stableHash } from "@/maker/motion/fingerprint";
import { motionIntents, presetTargets } from "@/maker/motion/intents";
import { MotionPlayer } from "@/maker/motion/player";

function seed() {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 640, height: 360, x: 0, y: 0, name: "Promo" }, LOCAL);
  const bg = addText(doc, { frameId, text: "", width: 640, height: 360, name: "Background" }, LOCAL);
  const a = addText(doc, { frameId, text: "Headline", width: 400, height: 60, y: 40 }, LOCAL);
  const b = addText(doc, { frameId, text: "Subline", width: 400, height: 40, y: 120 }, LOCAL);
  const kids = () => frameChildren(doc, frameId);
  return { doc, frameId, bg, a, b, ctx: { doc, frameId }, kids, node: (id: string) => kids().find((n) => n.id === id)! };
}

describe("motion intents, targets, fingerprint & player", () => {
  it("applies presets in one tx, edits/clears steps, sets timing, picks targets, and enforces locks/limits", () => {
    const s = seed(); let tx = 0; s.doc.on("afterTransaction", (t) => t.origin === LOCAL && tx++);
    expect(motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a, s.b], stagger: 0.1 }, s.ctx)).toEqual({ ok: true, status: "Fade up on 2 layers" });
    expect([tx, s.node(s.a).anim!.length > 0, s.node(s.b).anim!.length > 0]).toEqual([1, true, true]);
    expect(motionIntents["motion.setSteps"]({ nodeId: s.a, steps: s.node(s.a).anim!.map((x) => ({ ...x, dur: 0.9 })) }, s.ctx).ok).toBe(true);
    expect([s.node(s.a).anim!.every((x) => x.dur === 0.9), motionIntents["motion.clearNode"]({ nodeId: s.a }, s.ctx).ok, s.node(s.a).anim ?? null]).toEqual([true, true, null]);
    expect([motionIntents["motion.setTiming"]({ durationS: 2, fps: 24 }, s.ctx).ok, motionIntents["motion.setTiming"]({ fps: 60 }, s.ctx).ok]).toEqual([true, false]);
    expect(getFrame(s.doc, s.frameId)).toMatchObject({ durationS: 2, fps: 24 });
    const frame = getFrame(s.doc, s.frameId)!;
    expect([presetTargets(frame, s.kids(), [s.b]).map((n) => n.id), presetTargets(frame, s.kids(), []).map((n) => n.id)]).toEqual([[s.b], [s.a, s.b]]);

    const s2 = seed(); const ids = [s2.a, s2.b];
    for (let i = 0; i < 8; i++) ids.push(addText(s2.doc, { frameId: s2.frameId, text: `Row ${i}`, width: 200, height: 30, y: 160 + i * 20 }, LOCAL));
    const before = encodeStateAsUpdate(s2.doc);
    expect(motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: ids, stagger: 2 }, s2.ctx)).toMatchObject({ ok: false, reason: expect.stringMatching(/stagger/i) });
    expect(Buffer.from(encodeStateAsUpdate(s2.doc)).equals(Buffer.from(before))).toBe(true);

    setLocked(s2.doc, [s2.b], true, LOCAL);
    expect([motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s2.a, s2.b] }, s2.ctx), s2.node(s2.a).anim ?? null]).toEqual([expect.objectContaining({ ok: false, reason: expect.stringMatching(/is locked/) }), null]);

    motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s2.a] }, s2.ctx);
    const snapAnim = JSON.stringify(s2.node(s2.a).anim);
    setLocked(s2.doc, [s2.frameId], true, LOCAL);
    for (const r of [motionIntents["motion.applyPreset"]({ preset: "scale-pop", nodeIds: [s2.a] }, s2.ctx), motionIntents["motion.setSteps"]({ nodeId: s2.a, steps: s2.node(s2.a).anim! }, s2.ctx), motionIntents["motion.clearNode"]({ nodeId: s2.a }, s2.ctx)])
      expect(r).toEqual({ ok: false, reason: expect.stringMatching(/frame is locked/i) });
    expect(JSON.stringify(s2.node(s2.a).anim)).toBe(snapAnim);

    const adDoc = createCanvasDoc(); const adId = createFrame(adDoc, { makeType: "ad", width: 400, height: 400, x: 0, y: 0 }, LOCAL);
    expect(motionIntents["motion.setTiming"]({ durationS: 2 }, { doc: adDoc, frameId: adId })).toEqual({ ok: false, reason: "Select a motion frame first." });
  });

  it("hashes frame ignoring position/drag drift, matches legacy hashes, and drives MotionPlayer poses/loop/reduced", () => {
    const s = seed(); const frame = getFrame(s.doc, s.frameId)!; const fp = motionFingerprint(frame, s.kids());
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
    expect(motionFingerprint({ ...frame, left: frame.left + 500, top: frame.top - 80 }, s.kids().map((n) => ({ ...n, left: n.left + 500, top: n.top - 80 })))).toBe(fp);
    for (let k = 1; k <= 30; k++) moveBy(s.doc, [s.frameId], (((k * 37) % 11) + 1) / 0.75, -(((k * 13) % 7) + 1) / 0.75, LOCAL);
    expect([motionFingerprint(getFrame(s.doc, s.frameId)!, s.kids()), motionFingerprint({ ...frame, durationS: 3 }, s.kids()) === fp]).toEqual([fp, false]);
    motionIntents["motion.applyPreset"]({ preset: "fade-up", nodeIds: [s.a] }, s.ctx);
    expect(motionFingerprint(frame, s.kids())).not.toBe(fp);

    const pf = { left: 100, top: 50, width: 640, height: 360, background: "#101010", durationS: 4, fps: 30 } as Parameters<typeof motionFingerprint>[0];
    const pk = [{ id: "n1", type: "text", text: "Headline", left: 120.5, top: 80.25, width: 400, height: 60, anim: [{ prop: "y", t: 0, dur: 0.6, from: 24, to: 0, ease: "out" }] }, { id: "n2", type: "text", text: "Subline", left: 130, top: 150, width: 400, height: 40 }] as unknown as NativeNode[];
    expect(motionFingerprint(pf, pk)).toBe("264f3760");

    const df = { ...pf, left: 0, top: 0 }; const dk = [{ id: "n1", type: "text", text: "Headline", left: 0.1 + 0.2, top: 10, width: 400, height: 60 }] as unknown as NativeNode[];
    const legacy = stableHash({ w: 640, h: 360, bg: "#101010", d: 4, fps: 30, kids: dk });
    expect([legacy === motionFingerprint(df, dk), motionFingerprintMatches(legacy, df, dk), motionFingerprintMatches(motionFingerprint(df, dk), df, dk), motionFingerprintMatches(legacy, df, [{ ...dk[0]!, left: 1.3 }] as NativeNode[])]).toEqual([false, true, true, false]);

    const made: { opts: any; time: number; playing: boolean; stopped: boolean }[] = [];
    const clock = ((_f: number, _t: number, opts: any) => { const c = { opts, time: 0, playing: false, stopped: false }; made.push(c); return { get time() { return c.time; }, set time(v: number) { c.time = v; }, play: () => (c.playing = true), pause: () => (c.playing = false), stop: () => (c.stopped = true) }; }) as never;
    const anim: NativeNode["anim"] = [{ prop: "opacity", from: 0, to: 1, t: 0, dur: 1, ease: "linear" }];
    const p = new MotionPlayer(clock, () => false); p.open("c", "f", 5);
    const el = document.createElement("div"); p.bind("n", el, { anim });
    made[0]!.opts.onUpdate(0.25); expect(Number(el.style.opacity)).toBeCloseTo(poseAt(anim, 0.25).opacity, 3);
    p.seek(0.6); expect([made[0]!.time, Number(el.style.opacity)]).toEqual([0.6, 0.6]);
    p.seek(99); expect(p.time).toBe(5);
    p.play(); p.setLoop(true); expect([made.at(-1)!.opts.repeat, p.state]).toEqual([Infinity, expect.objectContaining({ loop: true, playing: true })]);
    p.close(); expect(p.state).toBeNull();
    const red = new MotionPlayer(clock, () => true); red.open("c", "f", 5); red.play(); expect(red.state?.playing).toBe(false);
  });
});
