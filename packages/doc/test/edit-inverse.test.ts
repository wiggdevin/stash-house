import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import {
  captureNodes, createCanvasDoc, createFrame, addText, groupIsFit, groupNodes, moveBy, nodeEditInverse, nodeEditInverseProblem,
  ops, revertNodeEdit, setBounds, setLocked, setStyle, setText, resizeFrame, mergeRunEdits, SERVER, type NodeEditInverse, type OpOrigin,
} from "../src/index.ts";

const A: OpOrigin = "agent:sol", U = "local-user" as const;
const get = (d: Y.Doc, id: string) => ((d.getMap("artboards").get(id) ?? d.getMap("sections").get(id)) as Y.Map<unknown> | undefined)?.toJSON() as Record<string, any> | undefined;
function canvas() {
  const d = createCanvasDoc();
  const frame = createFrame(d, { makeType: "ad", x: 0, y: 0, width: 800, height: 600 }, U);
  const text = addText(d, { frameId: frame, text: "Before", x: 10, y: 10, width: 200, height: 40 }, U);
  return { d, frame, text };
}
function record(d: Y.Doc, write: () => unknown): NodeEditInverse {
  const before = captureNodes(d);
  write();
  const inverse = nodeEditInverse(before, captureNodes(d))!;
  expect(nodeEditInverseProblem(JSON.parse(JSON.stringify(inverse)))).toBeNull();
  return JSON.parse(JSON.stringify(inverse)) as NodeEditInverse;
}

describe("revertNodeEdit", () => {
  it("puts an agent's text edit back, auto name included, and a repeat changes nothing", () => {
    const t = canvas(), was = get(t.d, t.text)!;
    const inverse = record(t.d, () => setText(t.d, t.text, "After", A));
    expect(revertNodeEdit(t.d, inverse, SERVER)).toEqual({ reverted: [t.text], removed: [], skipped: [] });
    expect(get(t.d, t.text)).toEqual(was);
    expect(revertNodeEdit(t.d, inverse, SERVER)).toEqual({ reverted: [], removed: [], skipped: [] });
  });

  it("keeps a value someone wrote since and reverts the rest", () => {
    const t = canvas(), size = get(t.d, t.text)!.fontSize;
    const inverse = record(t.d, () => { setStyle(t.d, [t.text], { fontSize: 99, color: "#ff0000" }, A); });
    setStyle(t.d, [t.text], { color: "#00ff00" }, U);
    expect(revertNodeEdit(t.d, inverse, SERVER).skipped).toEqual([{ id: t.text, keys: ["color"], why: "changed" }]);
    expect(get(t.d, t.text)).toMatchObject({ fontSize: size, color: "#00ff00" });
  });

  it("does not move half way: a node someone moved since keeps its place", () => {
    const t = canvas();
    const inverse = record(t.d, () => moveBy(t.d, [t.text], 30, 40, A));
    const x = get(t.d, t.text)!.left as number;
    moveBy(t.d, [t.text], 0, 5, U); // only top changes
    const out = revertNodeEdit(t.d, inverse, SERVER);
    expect(out.reverted).toEqual([]);
    expect(out.skipped).toEqual([{ id: t.text, keys: expect.arrayContaining(["left", "top"]), why: "changed" }]);
    expect(get(t.d, t.text)!.left).toBe(x);
  });

  it("removes a node the agent added, unless someone changed it since", () => {
    const t = canvas();
    let id = "";
    const inverse = record(t.d, () => { id = addText(t.d, { frameId: t.frame, text: "New", x: 0, y: 0, width: 100, height: 20 }, A); });
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(t.d));
    setText(copy, id, "Mine now", U);
    expect(revertNodeEdit(copy, inverse, SERVER).skipped).toEqual([{ id, keys: [], why: "changed" }]);
    expect(revertNodeEdit(t.d, inverse, SERVER).removed).toEqual([id]);
    expect(get(t.d, id)).toBeUndefined();
  });

  it("leaves a group someone widened since as it is, though the run only moved it, and says so", () => {
    const t = canvas(), g = groupNodes(t.d, [t.frame], "G", U);
    const inverse = record(t.d, () => moveBy(t.d, [t.frame], 100, 0, A));
    setBounds(t.d, g, { width: 2000 }, U);
    const out = revertNodeEdit(t.d, inverse, SERVER);
    expect(get(t.d, g)).toMatchObject({ left: 100, width: 2000 });
    expect(get(t.d, t.frame)!.left).toBe(0);
    expect(out.skipped).toContainEqual(expect.objectContaining({ id: g, why: "changed" }));
  });

  it("keeps a frame wide when a layer locked since would keep its new width and be cut off", () => {
    const t = canvas();
    const steps = [
      record(t.d, () => setBounds(t.d, t.frame, { width: 1600 }, A)), record(t.d, () => setBounds(t.d, t.text, { width: 900 }, A)),
      record(t.d, () => moveBy(t.d, [t.frame], 300, 0, A)),
    ];
    setLocked(t.d, [t.text], true, U);
    const frame = get(t.d, t.frame), text = get(t.d, t.text), out = revertNodeEdit(t.d, mergeRunEdits(steps), SERVER);
    expect([get(t.d, t.frame), get(t.d, t.text)]).toEqual([frame, text]);
    expect(out.skipped).toContainEqual(expect.objectContaining({ id: t.frame, why: "dependents" }));
  });

  it("leaves a locked node alone", () => {
    const t = canvas();
    const inverse = record(t.d, () => setText(t.d, t.text, "After", A));
    setLocked(t.d, [t.text], true, U);
    expect(revertNodeEdit(t.d, inverse, SERVER).skipped[0]).toMatchObject({ why: "locked" });
    expect(get(t.d, t.text)!.text).toBe("After");
  });

  it("refits an auto-fit group after moving its member back", () => {
    const d = createCanvasDoc();
    const ids = [0, 1000].map((x, i) => ops.placeItem(d, { itemId: "n" + i, itemKind: "image", x, y: 0 }, U));
    const g = groupNodes(d, ids, "G", U), width = get(d, g)!.width;
    const inverse = record(d, () => moveBy(d, [ids[1]!], 500, 0, A));
    expect(get(d, g)!.width).not.toBe(width);
    revertNodeEdit(d, inverse, SERVER);
    expect(get(d, g)!.width).toBe(width);
    expect(groupIsFit(d, g)).toBe(true);
  });
});

describe("undoing a whole run", () => {
  const revertRun = (d: Y.Doc, run: NodeEditInverse[]) => revertNodeEdit(d, mergeRunEdits(run), SERVER).skipped;
  const threeColors = () => {
    const t = canvas(), color = () => get(t.d, t.text)!.color as string;
    setStyle(t.d, [t.text], { color: "#0000ff" }, U);
    const run = ["#00ff00", "#ff0000"].map((c) => record(t.d, () => setStyle(t.d, [t.text], { color: c }, A)));
    return { ...t, run, color };
  };

  it("goes back past its own repeated edits", () => {
    const t = threeColors();
    expect(revertRun(t.d, t.run)).toEqual([]);
    expect(t.color()).toBe("#0000ff");
  });

  it("keeps a teammate's value even when the run held it on the way", () => {
    const t = threeColors();
    setStyle(t.d, [t.text], { color: "#00ff00" }, U);
    expect(revertRun(t.d, t.run)).toEqual([{ id: t.text, keys: ["color"], why: "changed" }]);
    expect(t.color()).toBe("#00ff00");
  });

  it("keeps a node it added and then edited once someone set the first value again", () => {
    const t = canvas();
    let id = "";
    const run = [record(t.d, () => { id = addText(t.d, { frameId: t.frame, text: "One", x: 0, y: 0, width: 100, height: 20 }, A); })];
    run.push(record(t.d, () => setText(t.d, id, "Two", A)));
    setText(t.d, id, "One", U);
    expect(revertRun(t.d, run)).toEqual([{ id, keys: [], why: "changed" }]);
    expect(get(t.d, id)!.text).toBe("One");
  });

  it("keeps a node it added once it has written over someone's words there, and gives them back", () => {
    const t = canvas();
    let id = "";
    const run = [record(t.d, () => { id = addText(t.d, { frameId: t.frame, text: "One", x: 0, y: 0, width: 100, height: 20 }, A); })];
    setText(t.d, id, "Two", U);
    run.push(record(t.d, () => setText(t.d, id, "One", A)));
    expect(revertRun(t.d, run)).toEqual([{ id, keys: [], why: "changed" }]);
    expect(get(t.d, id)!.text).toBe("Two");
    // asked again, nothing more goes
    expect(revertRun(t.d, run)).toEqual([{ id, keys: [], why: "changed" }]);
    expect(get(t.d, id)!.text).toBe("Two");
  });

  it("takes a moved frame's locked layer back with it", () => {
    const t = canvas();
    setLocked(t.d, [t.text], true, U);
    const was = get(t.d, t.text)!;
    const inverse = record(t.d, () => moveBy(t.d, [t.frame], 30, 40, A));
    expect(get(t.d, t.text)!.left).toBe(was.left + 30);
    expect(revertNodeEdit(t.d, inverse, SERVER).skipped).toEqual([]);
    expect(get(t.d, t.text)).toMatchObject({ left: was.left, top: was.top, locked: true });
  });

  it("takes a locked layer back with its frame when the run changed more than its place, and leaves the rest of it", () => {
    const t = canvas(), was = [t.frame, t.text].map((id) => get(t.d, id)!.left);
    const run = [record(t.d, () => setText(t.d, t.text, "After", A)), record(t.d, () => moveBy(t.d, [t.frame], 1000, 0, A))];
    setLocked(t.d, [t.text], true, U);
    expect(revertRun(t.d, run)).toEqual([{ id: t.text, keys: ["name", "text"], why: "locked" }]);
    expect([t.frame, t.text].map((id) => get(t.d, id)!.left)).toEqual(was);
    expect(get(t.d, t.text)).toMatchObject({ text: "After", locked: true });
  });

  it("does not move a node back when someone set one of its two places to the earlier value", () => {
    const t = canvas(), was = get(t.d, t.text)!;
    const inverse = record(t.d, () => moveBy(t.d, [t.text], 30, 40, A));
    moveBy(t.d, [t.text], 0, -40, U); // top is the old one again, left is still the agent's
    expect(revertRun(t.d, [inverse])).toEqual([{ id: t.text, keys: ["left"], why: "changed" }]);
    expect(get(t.d, t.text)).toMatchObject({ left: was.left + 30, top: was.top });
  });

  it("leaves a group's box as someone sized it when only a member's text goes back", () => {
    const t = canvas(), g = groupNodes(t.d, [t.frame], "G", U);
    const inverse = record(t.d, () => setText(t.d, t.text, "After", A));
    setBounds(t.d, g, { width: 2000 }, U);
    revertRun(t.d, [inverse]);
    expect(get(t.d, g)!.width).toBe(2000);
  });

  it("puts back a group the run sized itself", () => {
    const t = canvas(), g = groupNodes(t.d, [t.frame], "G", U), was = get(t.d, g)!.width;
    const inverse = record(t.d, () => setBounds(t.d, g, { width: was + 500 }, A));
    expect(revertRun(t.d, [inverse])).toEqual([]);
    expect(get(t.d, g)!.width).toBe(was);
  });

  it("goes back to what someone wrote between two of its writes, not past it", () => {
    const t = threeColors();
    setStyle(t.d, [t.text], { color: "#00ff00" }, U); // the run's first value, chosen again by a person
    t.run.push(record(t.d, () => setStyle(t.d, [t.text], { color: "#123456" }, A)));
    expect(revertRun(t.d, t.run)).toEqual([]);
    expect(t.color()).toBe("#00ff00");
  });

  it("does not bring back a place the run only passed through", () => {
    const t = canvas(), was = get(t.d, t.text)!;
    const run = [record(t.d, () => moveBy(t.d, [t.text], 50, 50, A)), record(t.d, () => moveBy(t.d, [t.text], 0, -50, A))];
    moveBy(t.d, [t.text], -50, 0, U);
    revertRun(t.d, run);
    expect(get(t.d, t.text)).toMatchObject({ left: was.left, top: was.top });
  });

  it("leaves the layers with a frame someone sized since", () => {
    const t = canvas(), was = get(t.d, t.text)!;
    const inverse = record(t.d, () => { moveBy(t.d, [t.frame], 100, 0, A); setBounds(t.d, t.frame, { width: 900 }, A); });
    setBounds(t.d, t.frame, { width: 1000 }, U);
    revertRun(t.d, [inverse]);
    expect(get(t.d, t.text)!.left).toBe(was.left + 100);
  });

  it("does not write over a group the run sized and someone sized again, when a member's text goes back too", () => {
    const t = canvas(), g = groupNodes(t.d, [t.frame], "G", U);
    const run = [record(t.d, () => setBounds(t.d, g, { width: 1600 }, A)), record(t.d, () => setText(t.d, t.text, "After", A))];
    setBounds(t.d, g, { width: 1200 }, U);
    revertRun(t.d, run);
    expect(get(t.d, g)!.width).toBe(1200);
  });

  describe("a frame the run moved", () => {
    const left = (d: Y.Doc, id: string) => get(d, id)!.left as number;
    const write = (d: Y.Doc, frameId: string, text = "Mine", o: OpOrigin = U, at = {}) => addText(d, { frameId, text, x: 10, y: 10, width: 200, height: 40, ...at }, o);

    it("stays, with its layers, once someone has put a layer in it", () => {
      const t = canvas(), was = left(t.d, t.text);
      const run = [record(t.d, () => moveBy(t.d, [t.frame], 1000, 0, A)), record(t.d, () => setText(t.d, t.text, "After", A))];
      const mine = write(t.d, t.frame), before = left(t.d, mine), at = left(t.d, t.frame);
      expect(revertRun(t.d, run)).toEqual([
        { id: t.frame, keys: ["left"], why: "dependents" },
        { id: t.text, keys: ["left"], why: "changed" },
      ]);
      expect([left(t.d, t.frame), left(t.d, t.text), left(t.d, mine)]).toEqual([at, was + 1000, before]);
      expect(get(t.d, t.text)!.text).toBe("Before");
    });

    it("stays when it was empty and someone's layer would end up outside it", () => {
      const d = createCanvasDoc(), frame = createFrame(d, { makeType: "ad", x: 0, y: 0, width: 800, height: 600 }, U), was = left(d, frame);
      const run = [record(d, () => moveBy(d, [frame], 1000, 0, A))], mine = write(d, frame);
      expect(revertRun(d, run)).toEqual([{ id: frame, keys: ["left"], why: "dependents" }]);
      setText(d, mine, "Still mine", U);
      moveBy(d, [mine], -1000, 0, U);
      expect(revertRun(d, run)).toEqual([]); // the layer is where the frame goes back to
      expect(left(d, frame)).toBe(was);
    });

    it("stays when someone's layer went in between two of its moves", () => {
      const t = canvas(), run = [record(t.d, () => moveBy(t.d, [t.frame], 1000, 0, A))], mine = write(t.d, t.frame);
      run.push(record(t.d, () => moveBy(t.d, [t.frame], 500, 0, A)));
      const at = [t.frame, t.text, mine].map((id) => left(t.d, id));
      expect(revertRun(t.d, run).map((s) => s.id).sort()).toEqual([t.frame, t.text, mine].sort());
      expect([t.frame, t.text, mine].map((id) => left(t.d, id))).toEqual(at);
    });

    it("stays when someone moved one of its layers between two of its moves", () => {
      const t = canvas(), run = [record(t.d, () => moveBy(t.d, [t.frame], 1000, 0, A))];
      moveBy(t.d, [t.text], 5, 0, U);
      run.push(record(t.d, () => moveBy(t.d, [t.frame], 500, 0, A)));
      const at = [t.frame, t.text].map((id) => left(t.d, id));
      revertRun(t.d, run);
      expect([t.frame, t.text].map((id) => left(t.d, id))).toEqual(at);
    });

    it("stays when a layer in it is locked since, after the run moved that layer too", () => {
      const t = canvas(), run = [record(t.d, () => moveBy(t.d, [t.frame], 1000, 0, A)), record(t.d, () => moveBy(t.d, [t.text], 20, 0, A))];
      setLocked(t.d, [t.text], true, U);
      const at = [t.frame, t.text].map((id) => left(t.d, id));
      expect(revertRun(t.d, run)[0]).toMatchObject({ id: t.frame });
      expect([t.frame, t.text].map((id) => left(t.d, id))).toEqual(at);
    });

    it("goes back to where someone put it between two of the run's moves, on both axes, and says so", () => {
      const t = canvas(), run = [record(t.d, () => moveBy(t.d, [t.frame], 1000, 700, A))];
      moveBy(t.d, [t.frame], 50, 0, U);
      const put = [t.frame, t.text].map((id) => [get(t.d, id)!.left, get(t.d, id)!.top]);
      run.push(record(t.d, () => moveBy(t.d, [t.frame], 500, 0, A)));
      expect(revertRun(t.d, run).map((s) => [s.id, s.why])).toEqual([[t.frame, "changed"], [t.text, "changed"]]);
      expect([t.frame, t.text].map((id) => [get(t.d, id)!.left, get(t.d, id)!.top])).toEqual(put);
    });

    it("goes back in full with the run's own layers in it, and with a layer it nudged", () => {
      const t = canvas(), was = [t.frame, t.text].map((id) => left(t.d, id));
      let early = "", late = "";
      const run = [
        record(t.d, () => { early = write(t.d, t.frame, "Early", A); }),
        record(t.d, () => moveBy(t.d, [t.frame], 1000, 0, A)),
        record(t.d, () => { late = write(t.d, t.frame, "Late", A); }),
        record(t.d, () => moveBy(t.d, [t.text], 20, 0, A)),
      ];
      expect(revertRun(t.d, run)).toEqual([]);
      expect([t.frame, t.text].map((id) => left(t.d, id))).toEqual(was);
      expect([get(t.d, early), get(t.d, late)]).toEqual([undefined, undefined]);
    });

    it("goes back when the run placed it without its layers", () => {
      const t = canvas(), was = left(t.d, t.frame);
      const run = [record(t.d, () => setBounds(t.d, t.frame, { left: was + 300 }, A))];
      expect(revertRun(t.d, run)).toEqual([]);
      expect(left(t.d, t.frame)).toBe(was);
    });
  });

  it("puts a frame's size back, unless a layer someone put in the new space would be cut off", () => {
    for (const x of [10, 900]) {
      const t = canvas(), run = [record(t.d, () => resizeFrame(t.d, t.frame, { width: 1400, height: 600 }, A))];
      const mine = addText(t.d, { frameId: t.frame, text: "Mine", x, y: 10, width: 200, height: 40 }, U);
      expect(revertRun(t.d, run).map((s) => [s.id, s.why])).toEqual(x === 10 ? [] : [[t.frame, "dependents"]]);
      expect(get(t.d, t.frame)!.width).toBe(x === 10 ? 800 : 1400);
      expect(get(t.d, mine)).toBeDefined();
    }
  });
});
