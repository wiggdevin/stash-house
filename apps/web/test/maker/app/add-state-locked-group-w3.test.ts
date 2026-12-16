/** Audit 2026-12-15 wave 3 (neon-maker-rest-r1-2): a screen inside a locked group gets a refusal, not a throw. */
import { createCanvasDoc, createFrame, groupNodes, LOCAL, makeFrames, setFrameMake, setLocked } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { appIntents } from "@/maker/app/intents";

const MAKE = "m_" + "d".repeat(32);

describe("app.addState in a locked group", () => {
  it("refuses with a reason and writes nothing", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 0, name: "Home", background: "#ffffff" }, LOCAL);
    setFrameMake(doc, id, MAKE, LOCAL);
    const group = groupNodes(doc, [id], "Flow", LOCAL);
    setLocked(doc, [group], true, LOCAL);
    let r: unknown;
    expect(() => {
      r = appIntents["app.addState"]({ frameId: id, state: "empty" }, { doc, canvasId: "qa-w3", makeId: MAKE });
    }).not.toThrow();
    expect(r).toEqual({ ok: false, reason: "Unlock the group to add a state." });
    expect(makeFrames(doc, MAKE).map((f) => f.name)).toEqual(["Home"]);
  });
});
