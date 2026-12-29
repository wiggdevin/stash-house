import { createCanvasDoc, createFrame, createUndoManager, LOCAL, setBounds } from "@stash/doc";
import { describe, expect, it } from "vitest";
import { createAgentUndo } from "../../src/canvas/agent-undo";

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
