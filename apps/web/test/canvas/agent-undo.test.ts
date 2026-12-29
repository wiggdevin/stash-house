import { createCanvasDoc, createFrame, createUndoManager, LOCAL, setBounds } from "@stash/doc";
import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { createAgentUndo, undoStep } from "../../src/canvas/agent-undo";

// The order Undo keeps between a person's own changes and the agent runs they started on the same canvas.

function setup() {
  const doc = createCanvasDoc(), um = createUndoManager(doc, LOCAL), agent = createAgentUndo(um);
  const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
  um.stopCapturing();
  const move = (left: number) => setBounds(doc, frame, { left }, LOCAL);
  /** A run from this page: the agent's write arrives from elsewhere, so the UndoManager never tracks it. */
  const run = (n: number, receiptId: string | null, during?: () => void) => {
    agent.start(n); setBounds(doc, frame, { top: n * 10 }, "agent:test"); during?.(); agent.receipt(n, receiptId); agent.end(n);
  };
  const left = () => (doc.getMap("artboards").get(frame) as { get(k: string): unknown }).get("left");
  return { doc, um, agent, move, run, left };
}

describe("agent runs in the canvas undo order", () => {
  it("takes a finished run first, then the person's own change before it, one press per run", () => {
    const { um, agent, move, run, left } = setup();
    move(100);
    run(1, "rec_1"); run(2, "rec_2");
    expect(agent.next()).toBe("rec_2");
    agent.took("rec_2");
    expect(agent.next()).toBe("rec_1");
    agent.took("rec_1");
    expect(agent.next()).toBeNull();
    um.undo();
    expect(left()).toBe(0);
  });

  it("puts a change the person makes after the run ahead of it, even straight away", () => {
    const { um, agent, move, run, left } = setup();
    move(100);
    run(1, "rec_1");
    move(200);
    expect(agent.next()).toBeNull();
    um.undo();
    expect(left()).toBe(100);
    expect(agent.next()).toBe("rec_1");
  });

  it("leaves a run alone when the person edited during it, and older runs after one that changed more than the canvas", () => {
    const { agent, move, run } = setup();
    run(1, "rec_1", () => move(50));
    expect(agent.next()).toBeNull();
    run(2, "rec_2"); run(3, null);
    expect(agent.next()).toBeNull();
  });

  it("waits while a run is going, forgets a receipt the chat already undid and ignores runs from before the page", () => {
    const { agent, run } = setup();
    agent.receipt(9, "rec_9");
    expect(agent.next()).toBeNull();
    run(1, "rec_1");
    agent.start(2);
    expect(agent.next()).toBeNull();
    agent.end(2);
    expect(agent.next()).toBe("rec_1");
    agent.drop("rec_1");
    expect(agent.next()).toBeNull();
  });

  it("clears the person's redo stack, and has nothing to redo for the run it took", () => {
    const { um, agent, move, run } = setup();
    move(100); um.undo();
    run(1, "rec_1");
    expect(um.redoStack).toHaveLength(0);
    agent.took("rec_1");
    expect(agent.noRedo()).toBe(true);
    move(300); um.undo();
    expect(agent.noRedo()).toBe(false);
  });
});

describe("the person's own step under an agent run that was undone", () => {
  /** The browser doc and the server's, where the agent writes and the run is undone; neither write is tracked here. */
  function synced() {
    const t = setup(), server = new Y.Doc();
    const pull = () => Y.applyUpdate(server, Y.encodeStateAsUpdate(t.doc, Y.encodeStateVector(server)), "remote");
    const push = () => Y.applyUpdate(t.doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(t.doc)), "remote");
    const serverSet = (value: number) => {
      const node = [...server.getMap("artboards").values()][0] as Y.Map<unknown>;
      node.set("left", value); push();
    };
    return { ...t, pull, serverSet };
  }

  it("is taken back once the run's values are back to what that step left", () => {
    const { um, agent, move, left, pull, serverSet } = synced();
    move(100); um.stopCapturing(); move(200); pull();
    agent.start(1); serverSet(999); agent.receipt(1, "rec_1"); agent.end(1);
    serverSet(200); agent.took("rec_1"); // the run's undo, written by the server
    undoStep(um);
    expect(left()).toBe(100);
    undoStep(um);
    expect(left()).toBe(0);
  });

  it("never overwrites a value someone else left there", () => {
    const { um, agent, move, left, pull, serverSet } = synced();
    um.clear(); // only the move is the person's to undo here
    move(100); pull();
    agent.start(1); serverSet(999); agent.end(1);
    undoStep(um);
    expect(left()).toBe(999);
  });

  it("does not carry on past a run when the newest step no longer does anything", () => {
    const { um, agent, move, left, pull, serverSet } = synced();
    move(100); um.stopCapturing(); pull();
    agent.start(1); agent.receipt(1, "rec_1"); agent.end(1);
    move(200); um.stopCapturing(); pull(); serverSet(555); // someone else wrote over it
    undoStep(um, agent.barrier());
    expect(left()).toBe(555);
    expect(agent.next()).toBe("rec_1");
    agent.start(2);
    expect(agent.waiting()).toBe(true);
  });
});
