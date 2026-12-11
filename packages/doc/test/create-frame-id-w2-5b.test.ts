/**
 * W2-5b: createFrame takes an optional id, so a frame and its make link land in one transaction (one undo step). An id
 * already used by a node or section is refused and writes nothing.
 */
import { describe, expect, it } from "vitest";
import { createCanvasDoc, createFrame, createUndoManager, getFrame, listFrames, uuidv7 } from "../src/index.ts";

const AGENT = "agent:chat" as const;
const MAKE = "m_" + "a".repeat(32);

describe("W2-5b createFrame with an id", () => {
  it("uses the given id and links the make in the same transaction", () => {
    const doc = createCanvasDoc();
    const id = uuidv7();
    let txs = 0;
    doc.on("afterTransaction", (t) => void (t.origin === AGENT && txs++));
    expect(createFrame(doc, { id, makeType: "site", presetId: "site-desktop", x: 10, y: 20, makeId: MAKE }, AGENT)).toBe(id);
    expect(getFrame(doc, id)).toMatchObject({ id, makeId: MAKE, left: 10, top: 20, createdBy: AGENT });
    expect(txs).toBe(1);
  });

  it("one undo step of that origin removes the frame", () => {
    const doc = createCanvasDoc();
    const undo = createUndoManager(doc, AGENT);
    const id = createFrame(doc, { id: uuidv7(), makeType: "site", presetId: "site-desktop", x: 0, y: 0, makeId: MAKE }, AGENT);
    undo.undo();
    expect(getFrame(doc, id)).toBeNull();
    expect(listFrames(doc)).toHaveLength(0);
  });

  it("refuses an id a node already has and writes nothing", () => {
    const doc = createCanvasDoc();
    const first = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, AGENT);
    expect(() => createFrame(doc, { id: first, makeType: "site", presetId: "site-desktop", x: 3000, y: 0, makeId: MAKE }, AGENT)).toThrow(/already/);
    expect(listFrames(doc)).toHaveLength(1);
    expect(getFrame(doc, first)!.makeId).toBeNull();
  });
});
