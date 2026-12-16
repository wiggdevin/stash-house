/**
 * Audit 2026-12-15 wave 3 (astra-maker-rest-r1-6, neon-maker-rest-r1-3): the flow player's Back and hotspots work on
 * the screens that still exist, so one Back press after a deleted screen moves one screen back.
 */
import { addShape, createCanvasDoc, createFrame, frameChildren, getFrame, joinMake, LOCAL, listFrames, remove, setFrameMake, setLink } from "@stash/doc";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeNode } from "@stash/schema";
import { FlowPlayer } from "@/maker/app/player";
import { appPlayer } from "@/maker/app/player-store";

const MAKE = "m_" + "e".repeat(32);

afterEach(() => {
  cleanup();
  appPlayer.close();
});

function flow(names: string[]) {
  const doc = createCanvasDoc();
  const ids = names.map((name, i) => {
    const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 500, y: 0, name, background: "#ffffff" }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  // Screen i links to screen i + 1; the last screen links to screen 2 (a hotspot after a deleted start).
  const buttons = ids.map((id, i) => {
    const b = addShape(doc, { frameId: id, x: 32, y: 700, width: 300, height: 56, shape: "rect", name: `Next ${i}` }, LOCAL);
    setLink(doc, b, ids[i + 1] ?? ids[1]!, LOCAL);
    return b;
  });
  const view = () => {
    const frames = listFrames(doc);
    const kids = new Map<string, readonly NativeNode[]>(frames.map((f) => [f.id, frameChildren(doc, f.id) as NativeNode[]]));
    return <FlowPlayer view={{ canvasId: "qa-w3", makeId: MAKE, startFrameId: ids[0]! }} frames={frames} childrenOf={kids} />;
  };
  return { doc, ids, buttons, view };
}
const title = () => screen.getByTestId("app-player").querySelector("[aria-live] .font-medium")?.textContent;

describe("FlowPlayer history after a deleted screen", () => {
  it("Back moves one screen back after the current screen is deleted", () => {
    const { doc, ids, buttons, view } = flow(["A", "B", "C"]);
    const r = render(view());
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${buttons[0]}`));
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${buttons[1]}`));
    expect(title()).toBe("C");
    remove(doc, [ids[2]!], LOCAL);
    r.rerender(view());
    expect(title()).toBe("B");
    fireEvent.click(screen.getByTestId("app-player-back"));
    expect(title()).toBe("A");
  });

  it("A to B to C to B, then C is deleted: one Back goes to A (review round 1)", () => {
    const { doc, ids, buttons, view } = flow(["A", "B", "C"]);
    // C links back to B.
    const r = render(view());
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${buttons[0]}`));
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${buttons[1]}`));
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${buttons[2]}`));
    expect(title()).toBe("B");
    remove(doc, [ids[2]!], LOCAL);
    r.rerender(view());
    expect(title()).toBe("B");
    fireEvent.click(screen.getByTestId("app-player-back"));
    expect(title()).toBe("A");
    expect((screen.getByTestId("app-player-back") as HTMLButtonElement).disabled).toBe(true);
  });

  it("a hotspot after a deleted start keeps Back on the screen it came from", () => {
    const { doc, ids, buttons, view } = flow(["A", "B", "C"]);
    const r = render(view());
    remove(doc, [ids[0]!], LOCAL);
    r.rerender(view());
    expect(title()).toBe("B");
    fireEvent.click(screen.getByTestId(`app-player-hotspot-${buttons[1]}`));
    expect(title()).toBe("C");
    expect((screen.getByTestId("app-player-back") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId("app-player-back"));
    expect(title()).toBe("B");
    expect(getFrame(doc, ids[1]!)).toBeTruthy();
  });
});
