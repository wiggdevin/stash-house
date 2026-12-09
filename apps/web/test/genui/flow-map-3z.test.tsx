/**
 * 3z WARN 5: a flow map is a map, not a filmstrip. Each screen names where its links go ("→ 2 Detail, 3 Done"), titles
 * wrap instead of truncating, the panel says "Flow · 3 screens · 3 links", and in a chat with the canvas open a tile
 * frames its screen. With no way to focus, the panel says it is read only.
 */
import { addText, createCanvasDoc, createFrame, joinMake, LOCAL, setFrameMake, setLink } from "@stash/doc";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneratedBlock } from "@/genui/GeneratedBlock";
import { PanelCanvas } from "@/genui/host";

const MAKE = "m_" + "b".repeat(32);
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function flow() {
  const doc = createCanvasDoc();
  const ids = ["Home", "Detail", "Order confirmed and paid"].map((name, i) => {
    const id = createFrame(doc, { makeType: "app-screen", presetId: "app-iphone", x: i * 600, y: 0, name }, LOCAL);
    if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
    else joinMake(doc, id, MAKE, i, LOCAL);
    return id;
  });
  const [s1, s2, s3] = ids as [string, string, string];
  const link = (from: string, to: string, text: string) => setLink(doc, addText(doc, { frameId: from, text, width: 200, height: 40 }, LOCAL), to, LOCAL);
  link(s1, s2, "Open");
  link(s1, s3, "Buy now");
  link(s2, s3, "Buy");
  return { doc, ids };
}
const src = (ids: string[]) => `root = FlowMap("Checkout", ${JSON.stringify(ids)})`;
function mount(doc: Y.Doc, ids: string[], focusNodes?: (ids: readonly string[]) => void) {
  render(
    <PanelCanvas.Provider value={{ doc, frameId: null, canvasId: "main", focusNodes }}>
      <GeneratedBlock libraryId="app" version={1} source={src(ids)} />
    </PanelCanvas.Provider>,
  );
}

describe("3z WARN 5: the flow map names its links", () => {
  it("each screen names its link destinations, titles wrap and the panel counts screens and links (3z WARN 5)", async () => {
    const { doc, ids } = flow();
    mount(doc, ids, () => {});
    const tiles = await screen.findAllByTestId("app-flow-tile");
    expect(screen.getByTestId("app-flow-summary").textContent).toBe("Flow · 3 screens · 3 links");
    expect(within(tiles[0]!).getByTestId("app-flow-to").textContent).toBe("→ 2 links to 2 Detail, 3 Order confirmed and paid");
    expect(within(tiles[1]!).getByTestId("app-flow-to").textContent).toBe("→ 1 link to 3 Order confirmed and paid");
    expect(within(tiles[2]!).queryByTestId("app-flow-to")).toBeNull();
    const title = within(tiles[2]!).getByText("Order confirmed and paid");
    expect(title.className).not.toContain("truncate");
  });

  it("in a chat with the canvas open a tile frames its screen (3z WARN 5)", async () => {
    const { doc, ids } = flow();
    const focusNodes = vi.fn();
    mount(doc, ids, focusNodes);
    const tiles = await screen.findAllByTestId("app-flow-tile");
    expect(tiles[1]!.tagName).toBe("BUTTON");
    fireEvent.click(tiles[1]!);
    expect(focusNodes).toHaveBeenCalledWith([ids[1]]);
  });

  it("with nothing to focus the panel says it is read only (3z WARN 5)", async () => {
    const { doc, ids } = flow();
    mount(doc, ids);
    await screen.findAllByTestId("app-flow-tile");
    expect(screen.getByTestId("app-flow-summary").textContent).toBe("Flow · 3 screens · 3 links · Read only");
  });
});
