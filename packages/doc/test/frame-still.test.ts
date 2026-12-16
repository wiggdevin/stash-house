/** W1-B1: the generation target allow list, and landing in one call that re-checks the approved state. */
import { describe, expect, it } from "vitest";
import {
  addLayer,
  createCanvasDoc,
  createFrame,
  frameChildren,
  generationTarget,
  getFrame,
  joinMake,
  landGeneration,
  LOCAL,
  remove,
  SERVER,
  setFrameMake,
  setLocked,
  setShotStill,
  STILL_SLOT,
  type LayerSourceItem,
} from "../src/index.ts";

const SB = "m_" + "a".repeat(32);
const SITE = "m_" + "b".repeat(32);
const KIT = "m_" + "c".repeat(32);
const image = (id: string): LayerSourceItem => ({ id, kind: "image", title: id, payload: { media: { root: "store", path: `${id}/r.png` }, width: 2048, height: 1152 } });

function board() {
  const doc = createCanvasDoc();
  const shots = [0, 1].map((i) => {
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2100, y: 0, name: `Shot ${i + 1}` }, LOCAL);
    if (i === 0) setFrameMake(doc, id, SB, LOCAL);
    else joinMake(doc, id, SB, i, LOCAL);
    return id;
  });
  const plain = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 3000, width: 1080, height: 1350, name: "Plain" }, LOCAL);
  const site = createFrame(doc, { makeType: "site", presetId: "custom", x: 4000, y: 3000, width: 1440, height: 900, name: "Site" }, LOCAL);
  setFrameMake(doc, site, SITE, LOCAL);
  const kit = createFrame(doc, { makeType: "brand-kit", presetId: "custom", x: 8000, y: 3000, width: 1200, height: 800, name: "Kit" }, LOCAL);
  setFrameMake(doc, kit, KIT, LOCAL);
  return { doc, shots, plain, site, kit };
}

describe("generationTarget", () => {
  it("allows a generated image to target a motion frame that already has a make", () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0 }, LOCAL);
    setFrameMake(doc, frameId, "m_0123456789abcdef0123456789abcdef", LOCAL);
    const target = generationTarget(doc, frameId);
    expect(target.ok).toBe(true);
    if (!target.ok) return;
    setFrameMake(doc, frameId, "m_" + "4".repeat(32), LOCAL);
    expect(landGeneration(doc, { frameId, state: target.state, item: image("u_1"), name: "Gen" }, SERVER).ok).toBe(false);
    expect(frameChildren(doc, frameId)).toEqual([]);
  });

  it("allows shots and unbound frames but refuses sites, bound kits, missing or locked frames", () => {
    const { doc, shots, plain, site, kit } = board();
    expect(generationTarget(doc, shots[0]!)).toMatchObject({ ok: true, kind: "shot" });
    expect(generationTarget(doc, plain)).toMatchObject({ ok: true, kind: "frame" });
    expect(generationTarget(doc, site)).toEqual({ ok: false, reason: expect.stringMatching(/site frame.*site tools/) });
    expect(generationTarget(doc, kit)).toEqual({ ok: false, reason: expect.stringMatching(/brand-kit make/) });
    expect(generationTarget(doc, "f_gone")).toEqual({ ok: false, reason: expect.stringMatching(/not on this canvas/) });
    setLocked(doc, [shots[1]!], true, LOCAL);
    expect(generationTarget(doc, shots[1]!)).toEqual({ ok: false, reason: expect.stringMatching(/locked/) });
  });

  it("refuses a site page view with its own reason", () => {
    const { doc } = board();
    const view = createFrame(doc, { makeType: "site", presetId: "custom", x: 6000, y: 3000, width: 1440, height: 900, name: "About" }, LOCAL);
    doc.transact(() => {
      const m = (doc.getMap("artboards").get(view) as import("yjs").Map<unknown>);
      m.set("makeId", SITE);
      m.set("sitePage", "/about");
    }, LOCAL);
    expect(generationTarget(doc, view)).toEqual({ ok: false, reason: expect.stringMatching(/page view of a site.*site tools/) });
  });

  it("refuses a shot whose still is locked, and its state changes when the still changes", () => {
    const { doc, shots } = board();
    const before = generationTarget(doc, shots[0]!);
    const still = addLayer(doc, { frameId: shots[0]!, itemId: "it_a", itemKind: "image", part: null, media: { root: "store", path: "it_a/r.png" }, mediaKind: "image", x: 0, y: 0, width: 1920, height: 1080, name: STILL_SLOT }, LOCAL);
    const after = generationTarget(doc, shots[0]!);
    expect(before.ok && after.ok && before.state !== after.state).toBe(true);
    setLocked(doc, [still], true, LOCAL);
    expect(generationTarget(doc, shots[0]!)).toEqual({ ok: false, reason: expect.stringMatching(/still .* is locked/) });
  });
});

describe("landGeneration", () => {
  it("replaces the shot's still with a cover layer at the back, the frame's size", () => {
    const { doc, shots } = board();
    const t = generationTarget(doc, shots[0]!);
    if (!t.ok) throw new Error(t.reason);
    const out = landGeneration(doc, { frameId: shots[0]!, state: t.state, item: image("u_1"), name: "Gen" }, SERVER);
    expect(out.ok).toBe(true);
    const kids = frameChildren(doc, shots[0]!);
    expect(kids[0]).toMatchObject({ type: "layer", itemId: "u_1", name: STILL_SLOT, fit: "cover", width: 1920, height: 1080 });
  });

  it("adds one layer to a frame with no make", () => {
    const { doc, plain } = board();
    const t = generationTarget(doc, plain);
    if (!t.ok) throw new Error(t.reason);
    expect(landGeneration(doc, { frameId: plain, state: t.state, item: image("u_2"), name: "Gen" }, SERVER).ok).toBe(true);
    expect(frameChildren(doc, plain)).toEqual([expect.objectContaining({ itemId: "u_2", width: 1080, height: 1350 })]);
  });

  it("lands nothing on a deleted, locked or changed frame, and never makes a deleted frame again", () => {
    const { doc, shots } = board();
    const states = shots.map((id) => {
      const t = generationTarget(doc, id);
      if (!t.ok) throw new Error(t.reason);
      return t.state;
    });
    remove(doc, [shots[0]!], LOCAL);
    expect(landGeneration(doc, { frameId: shots[0]!, state: states[0]!, item: image("u_3"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/not on this canvas/) });
    expect(getFrame(doc, shots[0]!)).toBeNull();
    setLocked(doc, [shots[1]!], true, LOCAL);
    expect(landGeneration(doc, { frameId: shots[1]!, state: states[1]!, item: image("u_3"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/locked/) });
    setLocked(doc, [shots[1]!], false, LOCAL);
    addLayer(doc, { frameId: shots[1]!, itemId: "it_b", itemKind: "image", part: null, media: { root: "store", path: "it_b/r.png" }, mediaKind: "image", x: 0, y: 0, width: 10, height: 10, name: STILL_SLOT }, LOCAL);
    expect(landGeneration(doc, { frameId: shots[1]!, state: states[1]!, item: image("u_3"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/changed after the approval/) });
    expect(frameChildren(doc, shots[1]!).map((n) => (n as { itemId?: string }).itemId)).toEqual(["it_b"]);
  });

  // Fix batch 1, B-03: the picker replaces a still under the same stable slot id; edits keep the id too.
  describe("a still that changed under the same slot id lands nothing", () => {
    const withStill = () => {
      const { doc, shots } = board();
      const set = setShotStill(doc, SB, shots[0]!, image("it_a"), null, LOCAL);
      if (!set.ok) throw new Error(set.reason);
      const t = generationTarget(doc, shots[0]!);
      if (!t.ok) throw new Error(t.reason);
      return { doc, shot: shots[0]!, slot: set.ids[0]!, state: t.state };
    };
    const edit = (doc: ReturnType<typeof createCanvasDoc>, id: string, fields: Record<string, unknown>) =>
      doc.transact(() => {
        const m = doc.getMap("artboards").get(id) as import("yjs").Map<unknown>;
        for (const [k, v] of Object.entries(fields)) m.set(k, v);
      }, LOCAL);

    it("image A replaced by image B with setShotStill (same slot id) while the job runs", () => {
      const { doc, shot, slot, state } = withStill();
      const b = setShotStill(doc, SB, shot, image("it_b"), null, LOCAL);
      expect(b).toEqual({ ok: true, ids: [slot] });
      expect(landGeneration(doc, { frameId: shot, state, item: image("u_9"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/changed after the approval/) });
      expect(frameChildren(doc, shot).map((n) => (n as { itemId?: string }).itemId)).toEqual(["it_b"]);
    });

    for (const [what, fields] of [
      ["moved", { x: 40, y: 30 }],
      ["resized", { width: 1000, height: 700 }],
      ["fit changed", { fit: "contain" }],
    ] as const) {
      it(`the still ${what} in place`, () => {
        const { doc, shot, slot, state } = withStill();
        edit(doc, slot, fields);
        expect(landGeneration(doc, { frameId: shot, state, item: image("u_9"), name: "Gen" }, SERVER)).toEqual({ ok: false, reason: expect.stringMatching(/changed after the approval/) });
        expect(frameChildren(doc, shot).map((n) => (n as { itemId?: string }).itemId)).toEqual(["it_a"]);
      });
    }

    it("an unchanged still still lands (the snapshot is stable)", () => {
      const { doc, shot, state } = withStill();
      expect(generationTarget(doc, shot)).toMatchObject({ ok: true, state });
      expect(landGeneration(doc, { frameId: shot, state, item: image("u_9"), name: "Gen" }, SERVER).ok).toBe(true);
    });
  });
});
