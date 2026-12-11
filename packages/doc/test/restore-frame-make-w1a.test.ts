/**
 * W1-A: restoreFrameMake puts back the make link, page and shot keys an agent call wrote on a frame, after that call
 * failed part-way. Only the keys it wrote, and each only while it still holds what the call wrote (fix batch 1, BLOCK 2).
 */
import { describe, expect, it } from "vitest";
import { createCanvasDoc, createFrame, getFrame, joinMake, LOCAL, restoreFrameMake, setFrameMake, setLocked, setShot } from "../src/index.ts";

const M = "m_" + "d".repeat(32);
const N = "m_" + "e".repeat(32);
const A = "agent:chat" as const;
const wrote = { makeId: M, page: 0, shotCaption: "a", shotType: "close", shotCamera: "pan", shotDurationS: 3 } as const;

function written() {
  const doc = createCanvasDoc();
  const f = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, background: "#151515" }, LOCAL);
  setShot(doc, f, { shotCaption: "old", shotTransition: "fade" }, LOCAL);
  const before = getFrame(doc, f)!;
  joinMake(doc, f, M, 0, A);
  setShot(doc, f, { shotCaption: "a", shotType: "close", shotCamera: "pan", shotDurationS: 3 }, A);
  return { doc, f, before };
}

describe("restoreFrameMake", () => {
  it("puts back the keys the call wrote, exactly (unset keys are deleted again), even on a frame locked since", () => {
    const { doc, f, before } = written();
    setLocked(doc, [f], true, LOCAL);
    expect(restoreFrameMake(doc, f, wrote, before, A)).toEqual([]);
    const after = getFrame(doc, f)!;
    expect({ ...after, locked: false }).toEqual(before);
    expect(Object.keys(after)).not.toContain("shotType");
  });

  it("leaves a key another client changed since, and a key the call did not write, and names the kept ones", () => {
    const { doc, f, before } = written();
    setShot(doc, f, { shotCaption: "user edit", shotTransition: "cut" }, LOCAL);
    setFrameMake(doc, f, N, LOCAL);
    expect(restoreFrameMake(doc, f, wrote, before, A).sort()).toEqual(["makeId", "shotCaption"]);
    expect(getFrame(doc, f)).toMatchObject({ makeId: N, shotCaption: "user edit", shotTransition: "cut" });
    expect(Object.keys(getFrame(doc, f)!)).not.toContain("shotType");
  });

  it("leaves a frame that is gone alone", () => {
    const doc = createCanvasDoc();
    expect(restoreFrameMake(doc, "nope", { makeId: M }, { makeId: null }, A)).toEqual([]);
  });
});
