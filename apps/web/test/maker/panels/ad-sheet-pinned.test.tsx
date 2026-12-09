/**
 * A pinned ad contact sheet (review 2z W5, W6): a locked panel or a frame locked while the plan is on its way does not
 * apply, and the applied layout lives in the panel's shared state, written in the same transaction as the layout.
 */
import { LOCAL, createCanvasDoc, createFrame, createUndoManager, frameChildren, getLivePanel, pinLivePanel, setLocked } from "@stash/doc";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useContext } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AdSheetContext, type AdSheetHost } from "@/genui/lib/ad/host";
import { adSheetSource } from "@/genui/lib/ad/source";
import { AdSheetPanel } from "@/maker/panels/ad-sheet-panel";
import { mockFetch } from "../brand/helpers";

let host: AdSheetHost | null = null;
vi.mock("@/genui/lib/ad/library", () => ({
  default: function Probe() {
    host = useContext(AdSheetContext);
    return <p data-testid="probe">{host.blocked ?? host.status}</p>;
  },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  host = null;
});

const SOURCE = adSheetSource("Quiet light", ["overlay", "split", "inset"]);

function setup(doc: Y.Doc = createCanvasDoc()) {
  const frame = createFrame(doc, { makeType: "ad", presetId: "ad-square", x: 0, y: 0, name: "Spring square" }, LOCAL);
  const panel = pinLivePanel(doc, { libraryId: "ad", version: 1, source: SOURCE, targetIds: [frame], x: 1500, y: 0, name: "Layouts" }, LOCAL);
  return { doc, frame, panel };
}
const mount = (doc: Y.Doc, frame: string, panel: string) =>
  render(<AdSheetPanel doc={doc} frameId={frame} canvasId="c-pinned" source={SOURCE} program="x" pinned panelId={panel} />);
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("pinned ad sheet locks (W5)", () => {
  it("a locked panel blocks and refuses an apply", async () => {
    mockFetch();
    const { doc, frame, panel } = setup();
    setLocked(doc, [panel], true, LOCAL);
    mount(doc, frame, panel);
    await waitFor(() => expect(host?.blocked).toBe("The panel is locked."));
    act(() => host!.apply("split"));
    await settle();
    expect(frameChildren(doc, frame)).toHaveLength(0);
  });

  it("a frame or panel locked while the plan is on its way is not changed", async () => {
    for (const lock of ["frame", "panel"] as const) {
      mockFetch();
      const { doc, frame, panel } = setup();
      mount(doc, frame, panel);
      await waitFor(() => expect(host?.blocked).toBeNull());
      act(() => host!.apply("split"));
      setLocked(doc, [lock === "frame" ? frame : panel], true, LOCAL);
      await settle();
      expect(frameChildren(doc, frame)).toHaveLength(0);
      expect(getLivePanel(doc, panel)!.state.appliedTemplate).toBeUndefined();
      cleanup();
      vi.unstubAllGlobals();
    }
  });
});

describe("pinned ad sheet applied state (W6)", () => {
  it("the applied layout is shared panel state: a peer sees it, and one undo removes it with the layout", async () => {
    mockFetch();
    const { doc, frame, panel } = setup();
    const undo = createUndoManager(doc, LOCAL);
    undo.stopCapturing();
    mount(doc, frame, panel);
    await waitFor(() => expect(host?.blocked).toBeNull());
    act(() => host!.apply("split"));
    await waitFor(() => expect(frameChildren(doc, frame).some((n) => n.name === "ad.headline")).toBe(true));
    expect(getLivePanel(doc, panel)!.state).toMatchObject({ appliedTemplate: "split", appliedFrameId: frame });
    expect(host!.applied).toBe("split");

    // A second peer (or a reload) reads the same mark from the doc.
    cleanup();
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    mount(peer, frame, panel);
    await waitFor(() => expect(host?.applied).toBe("split"));

    undo.undo();
    expect(frameChildren(doc, frame).filter((n) => n.name.startsWith("ad."))).toHaveLength(0);
    expect(getLivePanel(doc, panel)!.state.appliedTemplate).toBeUndefined();
  });
});
