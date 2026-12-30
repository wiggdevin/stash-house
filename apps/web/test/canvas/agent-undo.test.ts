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

describe("agent runs behind Cmd-Z", () => {
  it("takes finished runs newest first, one press each, when the person has no step of their own", () => {
    const { um, agent, run } = setup();
    um.clear();
    run(1, "rec_1"); run(2, "rec_2");
    expect(agent.next()).toBe("rec_2");
    agent.took("rec_2");
    expect(agent.next()).toBe("rec_1");
    agent.took("rec_1");
    expect([agent.next(), agent.noRedo()]).toEqual([null, true]);
  });

  it("never goes ahead of the person's own steps, from before the run or after it", () => {
    const { um, agent, move, run, left } = setup();
    um.clear();
    move(100); um.stopCapturing();
    run(1, "rec_1");
    expect(agent.next()).toBeNull();
    um.undo();
    expect(left()).toBe(0);
    expect(agent.next()).toBe("rec_1");
    move(200);
    expect([agent.next(), agent.noRedo()]).toEqual([null, false]);
  });

  it("keeps the person's redo when it takes a run", () => {
    const { um, agent, move, run, left } = setup();
    um.clear();
    move(100); um.stopCapturing();
    run(1, "rec_1");
    um.undo();
    agent.took(agent.next()!);
    expect(agent.noRedo()).toBe(false);
    um.redo();
    expect(left()).toBe(100);
  });

  it("offers nothing while a run is going, after one that changed more than the canvas, or after a reset", () => {
    const { um, agent, run } = setup();
    um.clear();
    agent.receipt(9, "rec_9");
    expect(agent.next()).toBeNull();
    run(1, "rec_1");
    agent.start(2);
    expect(agent.next()).toBeNull();
    agent.end(2);
    expect(agent.next()).toBe("rec_1");
    run(3, null);
    expect(agent.next()).toBeNull();
    run(4, "rec_4"); agent.reset();
    expect(agent.next()).toBeNull();
    run(5, "rec_5"); agent.drop("rec_5");
    expect(agent.next()).toBeNull();
  });
});
