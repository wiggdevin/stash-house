/**
 * W3-0 (integrator): the wave-3 frame and layer keys (storyboard shots, app screens, motion) in the sync gate, and
 * the ops that write them (joinMake, setShot, setPages, setLink, setAnim, setTiming).
 */
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import {
  addShape,
  addText,
  createCanvasDoc,
  createFrame,
  createUndoManager,
  entityProblem,
  getFrame,
  joinMake,
  makeFrames,
  remove,
  setAnim,
  setLink,
  setLocked,
  setPages,
  setShot,
  setTiming,
  updateProblem,
} from "../src/index.ts";

const U = "local-user" as const;
const M1 = `m_${"1".repeat(32)}`;
const M2 = `m_${"2".repeat(32)}`;
const json = (doc: Y.Doc, id: string) => (doc.getMap("artboards").get(id) as Y.Map<unknown>).toJSON();
const problemOf = (doc: Y.Doc, id: string) => entityProblem("artboards", id, json(doc, id));

/** Apply `edit` on a peer copy and run the sync gate on the update it makes. */
function gate(server: Y.Doc, edit: (peer: Y.Doc) => void): string | null {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
  const sv = Y.encodeStateVector(peer);
  edit(peer);
  return updateProblem(server, Y.encodeStateAsUpdate(peer, sv));
}

const frame = (doc: Y.Doc, makeType: "storyboard" | "app-screen" | "motion", presetId: string, makeId: string | null = null, page = 0) =>
  createFrame(doc, { makeType, presetId, x: 0, y: 0, makeId, page }, U);

describe("wave-3 keys in the sync gate", () => {
  it("each new frame and layer key parses through validate", () => {
    const doc = createCanvasDoc();
    const sb = frame(doc, "storyboard", "sb-wide", M1);
    setShot(doc, sb, { shotCaption: "Open on the street", shotType: "close", shotCamera: "push-in", shotDurationS: 2.5, shotTransition: "fade" }, U);
    const app = frame(doc, "app-screen", "app-iphone", M2);
    const app2 = frame(doc, "app-screen", "app-iphone", M2, 1);
    expect(getFrame(doc, app)!.device).toBe("iphone");
    const mo = frame(doc, "motion", "motion-wide");
    setTiming(doc, mo, { durationS: 6, fps: 24 }, U);
    const btn = addShape(doc, { frameId: app, shape: "rect", width: 100, height: 40 }, U);
    setLink(doc, btn, app2, U);
    const t = addText(doc, { frameId: mo, text: "Hi", width: 200, height: 60 }, U);
    setAnim(doc, t, [{ prop: "opacity", t: 0, dur: 0.6, from: 0, to: 1, ease: "easeOutExpo" }], U);
    for (const id of [sb, app, app2, mo, btn, t]) expect(problemOf(doc, id)).toBeNull();
    expect(json(doc, sb)).toMatchObject({ shotType: "close", shotDurationS: 2.5 });
    expect(json(doc, mo)).toMatchObject({ durationS: 6, fps: 24 });
    expect(json(doc, btn)).toMatchObject({ linkTo: app2 });

    // Bad values are refused from a peer.
    const set = (id: string, k: string, v: unknown) => gate(doc, (p) => (p.getMap("artboards").get(id) as Y.Map<unknown>).set(k, v));
    expect(set(sb, "shotType", "drone")).toMatch(/shotType/);
    expect(set(sb, "shotDurationS", 99)).toMatch(/shotDurationS/);
    expect(set(mo, "fps", 60)).toMatch(/fps/);
    expect(set(mo, "durationS", 30)).toMatch(/durationS/);
    expect(set(app, "device", "watch")).toMatch(/device/);
    expect(set(t, "anim", [{ prop: "opacity", t: 0, dur: 1, from: 0, to: 2, ease: "linear" }])).toMatch(/anim/);
    expect(set(t, "anim", [{ prop: "skew", t: 0, dur: 1, from: 0, to: 1, ease: "linear" }])).toMatch(/anim/);
    expect(set(btn, "linkTo", 7)).toMatch(/linkTo/);
    // Good values pass.
    expect(set(sb, "shotCaption", "New caption")).toBeNull();
    expect(set(t, "anim", [{ prop: "x", t: 0.2, dur: 0.5, from: -120, to: 0, ease: "backOut" }])).toBeNull();
  });

  it("deleting a screen that another layer links to is accepted", () => {
    const doc = createCanvasDoc();
    const a = frame(doc, "app-screen", "app-iphone", M1);
    const b = frame(doc, "app-screen", "app-iphone", M1, 1);
    const btn = addShape(doc, { frameId: a, shape: "rect", width: 100, height: 40 }, U);
    setLink(doc, btn, b, U);
    expect(gate(doc, (p) => remove(p, [b], U))).toBeNull();
    // The dangling link still parses: it is a node-id string, never resolved by the gate.
    remove(doc, [b], U);
    expect(problemOf(doc, btn)).toBeNull();
  });
});

describe("wave-3 ops", () => {
  it("setLink refuses another make's frame, a non-screen and a locked layer; null clears", () => {
    const doc = createCanvasDoc();
    const a = frame(doc, "app-screen", "app-iphone", M1);
    const own = frame(doc, "app-screen", "app-iphone", M1, 1);
    const other = frame(doc, "app-screen", "app-iphone", M2);
    const sb = frame(doc, "storyboard", "sb-wide", M1);
    const btn = addShape(doc, { frameId: a, shape: "rect", width: 100, height: 40 }, U);
    expect(() => setLink(doc, btn, other, U)).toThrow(/not a screen of this make/);
    expect(() => setLink(doc, btn, sb, U)).toThrow(/not an app screen/);
    expect(json(doc, btn).linkTo).toBeUndefined();
    setLink(doc, btn, own, U);
    expect(json(doc, btn).linkTo).toBe(own);
    setLink(doc, btn, null, U);
    expect("linkTo" in json(doc, btn)).toBe(false);
    expect(problemOf(doc, btn)).toBeNull();
    setLocked(doc, [btn], true, U);
    expect(() => setLink(doc, btn, own, U)).toThrow(/locked/);
    // A layer on a screen with no make has nothing to link to.
    const lone = frame(doc, "app-screen", "app-iphone");
    const b2 = addShape(doc, { frameId: lone, shape: "rect", width: 10, height: 10 }, U);
    expect(() => setLink(doc, b2, own, U)).toThrow(/not a screen of this make/);
  });

  it("setPages reorders a make's frames in one undo step and refuses a partial or mixed list", () => {
    const doc = createCanvasDoc();
    const ids = [0, 1, 2].map((page) => frame(doc, "storyboard", "sb-wide", M1, page));
    const stray = frame(doc, "storyboard", "sb-wide", M2);
    const undo = createUndoManager(doc, U);
    setPages(doc, [ids[2]!, ids[0]!, ids[1]!], U);
    expect(makeFrames(doc, M1).map((f) => f.id)).toEqual([ids[2], ids[0], ids[1]]);
    undo.undo();
    expect(makeFrames(doc, M1).map((f) => f.id)).toEqual(ids);
    expect(() => setPages(doc, [ids[1]!, ids[0]!], U)).toThrow(/every frame/);
    expect(() => setPages(doc, [...ids, stray], U)).toThrow(/one make/);
    expect(() => setPages(doc, [ids[0]!, ids[0]!, ids[1]!], U)).toThrow(/twice/);
    setLocked(doc, [ids[1]!], true, U);
    expect(() => setPages(doc, [ids[1]!, ids[0]!, ids[2]!], U)).toThrow(/locked/);
    expect(makeFrames(doc, M1).map((f) => f.id)).toEqual(ids);
  });

  it("joinMake adds a further frame to a multi-frame make, never across makes or types", () => {
    const doc = createCanvasDoc();
    frame(doc, "storyboard", "sb-wide", M1);
    const shot2 = frame(doc, "storyboard", "sb-wide");
    joinMake(doc, shot2, M1, 1, U);
    expect(getFrame(doc, shot2)).toMatchObject({ makeId: M1, page: 1 });
    expect(() => joinMake(doc, shot2, M2, 0, U)).toThrow(/another make/);
    const screen = frame(doc, "app-screen", "app-iphone");
    expect(() => joinMake(doc, screen, M1, 2, U)).toThrow(/storyboard frames/);
    const mo = frame(doc, "motion", "motion-wide");
    expect(() => joinMake(doc, mo, M1, 2, U)).toThrow(/motion frame/);
    expect(() => joinMake(doc, screen, "not-a-make", 0, U)).toThrow();
    expect(getFrame(doc, screen)!.makeId).toBeNull();
  });

  it("setShot, setTiming and setAnim check the make type, the values and the lock", () => {
    const doc = createCanvasDoc();
    const sb = frame(doc, "storyboard", "sb-wide");
    const mo = frame(doc, "motion", "motion-wide");
    expect(() => setShot(doc, mo, { shotCaption: "x" }, U)).toThrow(/storyboard/);
    expect(() => setShot(doc, sb, { shotDurationS: 0 }, U)).toThrow();
    setShot(doc, sb, { shotCaption: "One", shotType: "wide" }, U);
    setShot(doc, sb, { shotType: undefined }, U);
    expect(json(doc, sb)).toMatchObject({ shotCaption: "One" });
    expect("shotType" in json(doc, sb)).toBe(false);

    expect(() => setTiming(doc, sb, { durationS: 3 }, U)).toThrow(/motion/);
    expect(() => setTiming(doc, mo, { fps: 60 }, U)).toThrow();
    expect(() => setTiming(doc, mo, { durationS: 16 }, U)).toThrow();
    setTiming(doc, mo, { fps: 24 }, U);
    expect(json(doc, mo)).toMatchObject({ fps: 24 });
    expect("durationS" in json(doc, mo)).toBe(false);

    const onSb = addText(doc, { frameId: sb, text: "x", width: 10, height: 10 }, U);
    expect(() => setAnim(doc, onSb, [], U)).toThrow(/motion frame/);
    const t = addText(doc, { frameId: mo, text: "x", width: 10, height: 10 }, U);
    expect(() => setAnim(doc, t, [{ prop: "scale", t: 0, dur: 1, from: 0, to: 9, ease: "linear" }], U)).toThrow();
    setAnim(doc, t, [{ prop: "scale", t: 0, dur: 1, from: 0.5, to: 1, ease: "popOut" }], U);
    expect(json(doc, t).anim).toHaveLength(1);
    setAnim(doc, t, null, U);
    expect("anim" in json(doc, t)).toBe(false);

    setLocked(doc, [sb, mo, t], true, U);
    expect(() => setShot(doc, sb, { shotCaption: "y" }, U)).toThrow(/locked/);
    expect(() => setTiming(doc, mo, { fps: 30 }, U)).toThrow(/locked/);
    expect(() => setAnim(doc, t, null, U)).toThrow(/locked/);
  });
});
