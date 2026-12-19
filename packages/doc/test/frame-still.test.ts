import { describe, expect, it } from "vitest";
import { FRAME_CHILDREN_MAX } from "@stash/schema";
import {
  addLayer, createCanvasDoc, createFrame, frameChildren, generationTarget, getFrame, joinMake,
  landGeneration, remove, SERVER, setFrameMake, setLocked, setShotStill, STILL_SLOT,
} from "../src/index.ts";
import { arts, fillTexts, imgItem, U } from "./helpers.ts";

const SB = "m_" + "a".repeat(32), SITE = "m_" + "b".repeat(32), KIT = "m_" + "c".repeat(32);
function board() {
  const doc = createCanvasDoc();
  const shots = [0, 1].map((i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2100, y: 0, name: `Shot ${i + 1}` }, U);
    if (i === 0) setFrameMake(doc, id, SB, U); else joinMake(doc, id, SB, i, U);
    return id;
  });
  const plain = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 3000, width: 1080, height: 1350, name: "Plain" }, U);
  const site = createFrame(doc, { makeType: "site", presetId: "custom", x: 4000, y: 3000, width: 1440, height: 900, name: "Site" }, U);
  setFrameMake(doc, site, SITE, U);
  const kit = createFrame(doc, { makeType: "brand-kit", presetId: "custom", x: 8000, y: 3000, width: 1200, height: 800, name: "Kit" }, U);
  setFrameMake(doc, kit, KIT, U);
  return { doc, shots, plain, site, kit };
}

describe("generationTarget, landGeneration & setShotStill", () => {
  it("enforces target allow-list (shots, motion, unbound frames; refuses site, view, kit, missing, locked)", () => {
    const { doc, shots, plain, site, kit } = board();
    expect(generationTarget(doc, shots[0]!)).toMatchObject({ ok: true, kind: "shot" });
    expect(generationTarget(doc, plain)).toMatchObject({ ok: true, kind: "frame" });
    expect(generationTarget(doc, site)).toEqual({ ok: false, reason: expect.stringMatching(/site frame.*site tools/) });
    expect(generationTarget(doc, kit)).toEqual({ ok: false, reason: expect.stringMatching(/brand-kit make/) });
    expect(generationTarget(doc, "f_gone")).toEqual({ ok: false, reason: expect.stringMatching(/not on this canvas/) });
    const view = createFrame(doc, { makeType: "site", presetId: "custom", x: 6000, y: 3000, width: 1440, height: 900, name: "About" }, U);
    doc.transact(() => { arts(doc).get(view)!.set("makeId", SITE); arts(doc).get(view)!.set("sitePage", "/about"); }, U);
    expect(generationTarget(doc, view)).toEqual({ ok: false, reason: expect.stringMatching(/page view of a site.*site tools/) });
    const mo = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 6000 }, U);
    setFrameMake(doc, mo, "m_0123456789abcdef0123456789abcdef", U);
    const mt = generationTarget(doc, mo);
    expect(mt.ok).toBe(true);
    setFrameMake(doc, mo, "m_" + "4".repeat(32), U);
    expect(landGeneration(doc, { frameId: mo, state: (mt as { state: string }).state, item: imgItem("u_1"), name: "Gen" }, SERVER).ok).toBe(false);
    expect(frameChildren(doc, mo)).toEqual([]);
    setLocked(doc, [shots[1]!], true, U);
    expect(generationTarget(doc, shots[1]!)).toEqual({ ok: false, reason: expect.stringMatching(/locked/) });
    const before = generationTarget(doc, shots[0]!);
    const still = addLayer(doc, { frameId: shots[0]!, itemId: "it_a", itemKind: "image", part: null, media: { root: "store", path: "it_a/r.png" }, mediaKind: "image", x: 0, y: 0, width: 1920, height: 1080, name: STILL_SLOT }, U);
    const after = generationTarget(doc, shots[0]!);
    expect(before.ok && after.ok && before.state !== after.state).toBe(true);
    setLocked(doc, [still], true, U);
    expect(generationTarget(doc, shots[0]!)).toEqual({ ok: false, reason: expect.stringMatching(/still .* is locked/) });
  });
  it("lands on shots and plain frames, refuses deleted/locked/changed targets and full frames", { timeout: 20_000 }, () => {
    const { doc, shots, plain } = board();
    const t0 = generationTarget(doc, shots[0]!), tp = generationTarget(doc, plain), t1 = generationTarget(doc, shots[1]!);
    if (!t0.ok || !tp.ok || !t1.ok) throw new Error("expected ok");
    expect(landGeneration(doc, { frameId: shots[0]!, state: t0.state, item: imgItem("u_1"), name: "Gen" }, SERVER).ok).toBe(true);
    expect(frameChildren(doc, shots[0]!)[0]).toMatchObject({ type: "layer", itemId: "u_1", name: STILL_SLOT, fit: "cover", width: 1920, height: 1080 });
    expect(landGeneration(doc, { frameId: plain, state: tp.state, item: imgItem("u_2"), name: "Gen" }, SERVER).ok).toBe(true);
    expect(frameChildren(doc, plain)).toEqual([expect.objectContaining({ itemId: "u_2", width: 1080, height: 1350 })]);
    remove(doc, [shots[0]!], U);
    expect(landGeneration(doc, { frameId: shots[0]!, state: t0.state, item: imgItem("u_3"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/not on this canvas/) });
    expect(getFrame(doc, shots[0]!)).toBeNull();
    setLocked(doc, [shots[1]!], true, U);
    expect(landGeneration(doc, { frameId: shots[1]!, state: t1.state, item: imgItem("u_3"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/locked/) });
    setLocked(doc, [shots[1]!], false, U);
    addLayer(doc, { frameId: shots[1]!, itemId: "it_b", itemKind: "image", part: null, media: { root: "store", path: "it_b/r.png" }, mediaKind: "image", x: 0, y: 0, width: 10, height: 10, name: STILL_SLOT }, U);
    expect(landGeneration(doc, { frameId: shots[1]!, state: t1.state, item: imgItem("u_3"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/changed after the approval/) });
    expect(frameChildren(doc, shots[1]!).map((n) => (n as { itemId?: string }).itemId)).toEqual(["it_b"]);
    // Full frames answer 'full' instead of throwing.
    const fullDoc = createCanvasDoc();
    const fp = createFrame(fullDoc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 1080, height: 1350, name: "Full" }, U);
    fillTexts(fullDoc, fp, FRAME_CHILDREN_MAX);
    const ft = generationTarget(fullDoc, fp);
    expect(ft.ok && landGeneration(fullDoc, { frameId: fp, state: ft.state, item: imgItem("u_1"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/full/) });
    const fs = createFrame(fullDoc, { makeType: "storyboard", presetId: "sb-wide", x: 3000, y: 0, name: "Shot" }, U);
    setFrameMake(fullDoc, fs, SB, U);
    fillTexts(fullDoc, fs, FRAME_CHILDREN_MAX);
    expect(setShotStill(fullDoc, SB, fs, imgItem("u_2"))).toEqual({ ok: false, reason: expect.stringMatching(/full/) });
  });
  it("detects still replacement or in-place edits under the same slot id, and lands when unchanged", () => {
    const withStill = () => {
      const { doc, shots } = board(), set = setShotStill(doc, SB, shots[0]!, imgItem("it_a"), null, U), t = generationTarget(doc, shots[0]!);
      if (!set.ok || !t.ok) throw new Error("setup failed");
      return { doc, shot: shots[0]!, slot: set.ids[0]!, state: t.state };
    };
    const r0 = withStill();
    expect(setShotStill(r0.doc, SB, r0.shot, imgItem("it_b"), null, U)).toEqual({ ok: true, ids: [r0.slot] });
    expect(landGeneration(r0.doc, { frameId: r0.shot, state: r0.state, item: imgItem("u_9"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/changed after the approval/) });
    expect(frameChildren(r0.doc, r0.shot).map((n) => (n as { itemId?: string }).itemId)).toEqual(["it_b"]);
    for (const fields of [{ x: 40, y: 30 }, { width: 1000, height: 700 }, { fit: "contain" }]) {
      const r = withStill();
      r.doc.transact(() => Object.entries(fields).forEach(([k, v]) => arts(r.doc).get(r.slot)!.set(k, v)), U);
      expect(landGeneration(r.doc, { frameId: r.shot, state: r.state, item: imgItem("u_9"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/changed after the approval/) });
    }
    const rOk = withStill();
    expect(generationTarget(rOk.doc, rOk.shot)).toMatchObject({ ok: true, state: rOk.state });
    expect(landGeneration(rOk.doc, { frameId: rOk.shot, state: rOk.state, item: imgItem("u_9"), name: "Gen" }, SERVER).ok).toBe(true);
  });
});
