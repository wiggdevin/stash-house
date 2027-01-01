import { addCard, createCanvasDoc, getCard, groupNodes, LOCAL, ops } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { FrameDevices } from "@/maker/site/interact-layer";
import { setFrameDevices } from "@/maker/site/frame-view";
import { siteKey } from "@/maker/site/useSite";
import { placeCard, renderHost, stubFetch } from "./helpers";
import { resetSiteUi, siteFrame, siteStateOf, TWO_PAGES } from "../maker/site/ui-helpers";

const makeQc = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const wrap = (ui: React.ReactNode, qc = makeQc()) => render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);

beforeEach(() => { stubFetch(); });
afterEach(() => {
  resetSiteUi();
  cleanup();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("canvas Cmd+Z undo and title/frame dragging", () => {
  it("runs canvas Cmd+Z even when focus is on a non-body button (e.g. rail/toolbar) or inside data-canvas-undo", () => {
    const doc = createCanvasDoc();
    const id = placeCard(doc, 100, 100);
    wrap(
      <div>
        <button type="button" data-testid="outside-btn">Outside</button>
        <div data-hotkey-boundary="" data-canvas-undo="">
          <button type="button" data-testid="panel-btn">Inside panel</button>
        </div>
        <CanvasHost canvasId="c-undo" doc={doc} initialViewport={{ x: 0, y: 0, zoom: 1 }} viewportSize={{ width: 1200, height: 800 }} />
      </div>,
    );

    ops.moveNodes(doc, [id], 80, 40, LOCAL);
    expect(doc.getMap<any>("artboards").get(id).get("left")).toBe(180);

    const outside = screen.getByTestId("outside-btn");
    outside.focus();
    fireEvent.keyDown(outside, { key: "z", metaKey: true, bubbles: true });
    expect(doc.getMap<any>("artboards").get(id).get("left")).toBe(100);

    const panelBtn = screen.getByTestId("panel-btn");
    panelBtn.focus();
    fireEvent.keyDown(panelBtn, { key: "z", metaKey: true, shiftKey: true, bubbles: true });
    expect(doc.getMap<any>("artboards").get(id).get("left")).toBe(180);
  });

  it("drags an item card by its caption (caption no longer has pointer-events-none)", () => {
    const doc = createCanvasDoc();
    const id = placeCard(doc, 200, 200);
    renderHost(doc);

    const host = screen.getByTestId("canvas-host");
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);

    const caption = screen.getByTestId(`canvas-node-caption-${id}`);
    expect(caption.className).not.toContain("pointer-events-none");
    fireEvent.pointerDown(caption, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(host, { pointerId: 1, clientX: 160, clientY: 130 });
    fireEvent.pointerUp(host, { pointerId: 1, clientX: 160, clientY: 130 });

    expect(doc.getMap<any>("artboards").get(id).get("left")).toBe(260);
    expect(doc.getMap<any>("artboards").get(id).get("top")).toBe(230);
  });

  it("drags a note card by its unfocused title and focuses the title on click without drag", () => {
    const doc = createCanvasDoc();
    const id = addCard(doc, { cardKind: "note", title: "Ideas", body: "Hello", x: 200, y: 200 }, LOCAL);
    renderHost(doc);

    const host = screen.getByTestId("canvas-host");
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    const title = screen.getByTestId("canvas-card-title") as HTMLInputElement;
    const before = { left: getCard(doc, id)!.left, top: getCard(doc, id)!.top };

    // Drag without focusing
    fireEvent.pointerDown(title, { button: 0, pointerId: 2, clientX: 200, clientY: 160 });
    fireEvent.pointerMove(host, { pointerId: 2, clientX: 250, clientY: 190 });
    fireEvent.pointerUp(host, { pointerId: 2, clientX: 250, clientY: 190 });
    expect(getCard(doc, id)!.left).toBe(before.left + 50);
    expect(getCard(doc, id)!.top).toBe(before.top + 30);
    expect(document.activeElement).not.toBe(title);

    // Click without dragging focuses the title for editing
    fireEvent.pointerDown(title, { button: 0, pointerId: 3, clientX: 250, clientY: 190 });
    fireEvent.pointerUp(host, { pointerId: 3, clientX: 250, clientY: 190 });
    expect(document.activeElement).toBe(title);
  });

  it("drags a reference group by its title bar and enters rename on click without drag", () => {
    const doc = createCanvasDoc();
    const a = placeCard(doc, 100, 100);
    const b = placeCard(doc, 260, 100);
    groupNodes(doc, [a, b], "Moodboard", LOCAL);
    renderHost(doc);

    const host = screen.getByTestId("canvas-host");
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    const titleBtn = screen.getByRole("button", { name: "Rename group Moodboard" });

    // Drag group by title
    fireEvent.pointerDown(titleBtn, { button: 0, pointerId: 4, clientX: 100, clientY: 40 });
    fireEvent.pointerMove(host, { pointerId: 4, clientX: 170, clientY: 85 });
    fireEvent.pointerUp(host, { pointerId: 4, clientX: 170, clientY: 85 });

    expect(doc.getMap<any>("artboards").get(a).get("left")).toBe(170);
    expect(doc.getMap<any>("artboards").get(b).get("left")).toBe(330);
    expect(screen.queryByLabelText("Group title")).toBeNull();

    // Click without dragging enters rename
    fireEvent.pointerDown(titleBtn, { button: 0, pointerId: 5, clientX: 170, clientY: 85 });
    fireEvent.pointerUp(host, { pointerId: 5, clientX: 170, clientY: 85 });
    expect(screen.getByLabelText("Group title")).toBeTruthy();
  });

  it("forwards pointerDown on expanded site device views to onNodeDown so the parent frame can be dragged", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    const qc = makeQc();
    const makeId = `m_${"c".repeat(32)}`;
    const frame = siteFrame("f-site", { makeId });
    qc.setQueryData(siteKey(makeId), siteStateOf(makeId, frame.id, { canvasId: "c-dev", title: "Landing", rev: 1, pages: TWO_PAGES, versions: [] }));
    setFrameDevices(frame.id, true);
    const onNodeDown = vi.fn();
    wrap(<FrameDevices canvasId="c-dev" frame={frame} kids={0} zoom={1} view={undefined} onNodeDown={onNodeDown} />, qc);

    const tablet = screen.getByTestId(`site-device-view-tablet-${frame.id}`);
    const surface = tablet.querySelector("div.pointer-events-auto")!;
    fireEvent.pointerDown(surface, { button: 0, pointerType: "mouse" });
    expect(onNodeDown).toHaveBeenCalledTimes(1);
    expect(onNodeDown.mock.calls[0]?.[1]).toBe(frame.id);
  });
});
