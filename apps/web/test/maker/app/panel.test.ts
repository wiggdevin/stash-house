/** App panel data (A1): readFlow reads one make in page order with its links, and flowColumns stacks states under their screen. */
import { addShape, createCanvasDoc, createFrame, getFrame, joinMake, LOCAL, remove, setFrameMake, setLink, setLocked } from "@stash/doc";
import type { FrameNode } from "@stash/schema";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFlow } from "@/maker/app/use-flow";
import { flowColumns } from "@/genui/lib/app/parts";
import { Panel } from "@/maker/panels/app-screen";

const MAKE = "m_" + "d".repeat(32);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function flow() {
  const doc = createCanvasDoc();
  const ids = ["Welcome", "Sign up", "Done"].map((name, i) => {
    const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 473, y: 0, name, background: "#ffffff" }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  // A screen of another make is not part of this flow.
  createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: 0, y: 2000, name: "Elsewhere", background: "#ffffff" }, LOCAL);
  const button = addShape(doc, { frameId: ids[0]!, x: 32, y: 724, width: 329, height: 56, shape: "rect", name: "Button" }, LOCAL);
  setLink(doc, button, ids[1]!, LOCAL);
  return { doc, ids, button };
}

describe("readFlow", () => {
  it("reads the make's screens in page order, their layers and the link", () => {
    const { doc, ids, button } = flow();
    const f = readFlow(doc, MAKE);
    expect(f.screens.map((s) => s.name)).toEqual(["Welcome", "Sign up", "Done"]);
    expect(f.kids.get(ids[0]!)?.map((n) => n.id)).toContain(button);
    expect(f.links).toHaveLength(1);
    expect(f.links[0]).toMatchObject({ nodeId: button, fromFrameId: ids[0], toFrameId: ids[1], index: 1 });
    expect(f.broken).toEqual([]);
  });

  it("reports a link whose target screen was deleted as broken", () => {
    const { doc, ids, button } = flow();
    remove(doc, [ids[1]!], LOCAL);
    const f = readFlow(doc, MAKE);
    expect(f.links).toEqual([]);
    expect(f.broken).toEqual([{ nodeId: button, frameId: ids[0] }]);
  });
});

it("reports the locked broken link left after clearing the unlocked link", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const { doc, ids, button } = flow();
  const unlocked = addShape(doc, { frameId: ids[0]!, width: 100, height: 60, shape: "rect", name: "Back" }, LOCAL);
  setLink(doc, unlocked, ids[1]!, LOCAL);
  setLocked(doc, [button], true, LOCAL);
  remove(doc, [ids[1]!], LOCAL);
  render(createElement(Panel, { canvasId: "c", doc, frame: getFrame(doc, ids[0]!)!, selectedNodeIds: [ids[0]!] }));
  fireEvent.click(screen.getByTestId("app-broken-clear"));
  expect(readFlow(doc, MAKE).broken.map((link) => link.nodeId)).toEqual([button]);
  expect(screen.getByTestId("app-status").textContent).toBe("Cleared 1 broken link. Unlock “Button” on “Welcome” to clear the remaining link.");
});

describe("flowColumns", () => {
  const s = (id: string, name: string) => ({ id, name }) as FrameNode;
  it("stacks each state under its screen and keeps screen order", () => {
    const cols = flowColumns([s("a", "Welcome"), s("b", "Welcome · empty"), s("c", "Sign up"), s("d", "Welcome · error"), s("e", "Sign up · loading")]);
    expect(cols.map((c) => c.map((f) => f.id))).toEqual([["a", "b", "d"], ["c", "e"]]);
  });
  it("gives a state with no base screen its own column", () => {
    const cols = flowColumns([s("a", "Ghost · empty"), s("b", "Done")]);
    expect(cols.map((c) => c.map((f) => f.id))).toEqual([["a"], ["b"]]);
  });
});
