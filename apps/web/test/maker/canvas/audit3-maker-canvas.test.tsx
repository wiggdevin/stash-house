import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, rename, SERVER } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { NumField, TextField } from "@/maker-canvas/fields";
import { insertIntoFrame } from "@/maker-canvas/insert";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 }))));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete window.stash; });

const renderCanvas = (doc: ReturnType<typeof createCanvasDoc>) => render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 0.25 }} />
  </QueryClientProvider>,
);
const clickNode = (testid: string) => {
  fireEvent.pointerDown(screen.getByTestId(testid), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
};

describe("maker-canvas draft, culling, and swatch regression checks", () => {
  it("keeps the text editor and draft while its frame is panned out of view", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const noop = () => undefined;
    const layer = (view: { left: number; top: number; right: number; bottom: number }) => (
      <FrameLayer frames={[getFrame(doc, frame)!]} childrenOf={new Map([[frame, frameChildren(doc, frame)]])} selected={new Set([text])} zoom={1} view={view} editingId={text} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCommitText={noop} onCancelEdit={noop} />
    );
    const near = { left: -2000, top: -2000, right: 2000, bottom: 2000 }, far = { left: 50_000, top: 50_000, right: 52_000, bottom: 52_000 };
    const { rerender } = render(layer(near));
    fireEvent.change(screen.getByTestId(`maker-text-editor-${text}`), { target: { value: "Draft" } });
    rerender(layer(far));
    rerender(layer(near));
    expect((screen.queryByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement | null)?.value).toBe("Draft");
  });

  it.each(["Draft", " Draft "])("blurring an untouched frame-name input (%j) keeps a peer's rename", (initial) => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    (doc.getMap("artboards").get(frame) as { set(k: string, v: unknown): void }).set("name", initial);
    renderCanvas(doc);
    clickNode(`maker-frame-${frame}`);
    fireEvent.click(screen.getByRole("button", { name: /Rename frame/ }));
    const input = within(screen.getByTestId("maker-inspector")).getByLabelText("Frame name") as HTMLInputElement;
    expect(input.value).toBe(initial);
    act(() => rename(doc, frame, "Approved", SERVER));
    fireEvent.blur(input);
    expect(getFrame(doc, frame)!.name).toBe("Approved");
  });

  it("NumField and TextField hold typed drafts, handle peer conflicts on blur/Enter/Escape, and ignore reverted drafts", () => {
    const nums: number[] = [];
    const numF = (v: number) => <NumField id="syn-x" label="X" value={v} min={-1000} max={1000} onCommit={(n) => nums.push(n)} />;
    const nr = render(numF(10));
    const ni = screen.getByTestId("syn-x") as HTMLInputElement;
    nr.rerender(numF(20));
    expect(ni.value).toBe("20");
    fireEvent.change(ni, { target: { value: "420" } });
    nr.rerender(numF(50));
    expect(ni.value).toBe("420");
    fireEvent.blur(ni);
    expect(nums).toEqual([]);
    expect(screen.getByTestId("syn-x-conflict")).toBeTruthy();
    fireEvent.keyDown(ni, { key: "Enter" });
    expect(nums).toEqual([420]);
    nr.rerender(numF(420));
    nr.rerender(numF(30));
    expect(ni.value).toBe("30");
    // Normal blur without conflict commits; reverting to start does not overwrite peer.
    fireEvent.change(ni, { target: { value: "40" } });
    fireEvent.blur(ni);
    expect(nums).toEqual([420, 40]);
    nr.rerender(numF(40));
    fireEvent.change(ni, { target: { value: "99" } });
    nr.rerender(numF(70));
    fireEvent.change(ni, { target: { value: "40" } });
    fireEvent.blur(ni);
    expect(nums).toEqual([420, 40]);
    expect(ni.value).toBe("70");
    cleanup();

    const texts: string[] = [];
    const txtF = (v: string) => <TextField id="syn-name" label="Name" value={v} max={100} onCommit={(s) => texts.push(s)} />;
    const tr = render(txtF("A"));
    const ti = screen.getByTestId("syn-name") as HTMLInputElement;
    fireEvent.change(ti, { target: { value: "Mine" } });
    tr.rerender(txtF("Theirs"));
    fireEvent.blur(ti);
    expect(texts).toEqual([]);
    expect(screen.getByTestId("syn-name-conflict").textContent).toMatch(/someone else/i);
    fireEvent.keyDown(ti, { key: "Escape" });
    expect(ti.value).toBe("Theirs");
    expect(screen.queryByTestId("syn-name-conflict")).toBeNull();
    fireEvent.change(ti, { target: { value: "New" } });
    tr.rerender(txtF("Other"));
    fireEvent.keyDown(ti, { key: "Enter" });
    expect(texts).toEqual(["New"]);
    tr.rerender(txtF("New"));
    tr.rerender(txtF("Later"));
    expect(ti.value).toBe("Later");
  });

  it("a draft typed for one layer does not follow selection onto another", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const a = addText(doc, { frameId: frame, text: "A", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const b = addText(doc, { frameId: frame, text: "B", x: 100, y: 600, width: 480, height: 110 }, LOCAL);
    renderCanvas(doc);
    clickNode(`maker-node-${a}`);
    fireEvent.change(screen.getByTestId("maker-text-size"), { target: { value: "333" } });
    clickNode(`maker-node-${b}`);
    const size = (doc.getMap("artboards").get(b) as { get(k: string): unknown }).get("fontSize");
    expect((screen.getByTestId("maker-text-size") as HTMLInputElement).value).toBe(String(size));
  });

  it("keeps inserted swatches inside square, wide (8/row), and 16px sliver frames", () => {
    const doc = createCanvasDoc();
    const sq = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 1080, height: 1080, name: "Sq" }, LOCAL);
    for (let i = 0; i < 12; i++) insertIntoFrame(doc, getFrame(doc, sq)!, "swatch", LOCAL);
    const fsq = getFrame(doc, sq)!;
    for (const s of frameChildren(doc, sq)) expect(s.left + s.width / 2 - (fsq.left - fsq.width / 2)).toBeLessThanOrEqual(fsq.width);

    const wide = createFrame(doc, { makeType: "ad", presetId: "custom", x: 3000, y: 0, width: 1920, height: 1080, name: "Wide" }, LOCAL);
    for (let i = 0; i < 9; i++) insertIntoFrame(doc, getFrame(doc, wide)!, "swatch", LOCAL);
    const tops = frameChildren(doc, wide).map((s) => s.top);
    expect(tops.filter((t) => t === tops[0]).length).toBe(8);

    const sliver = createFrame(doc, { makeType: "ad", presetId: "custom", x: 6000, y: 0, width: 16, height: 400, name: "Sliver" }, LOCAL);
    insertIntoFrame(doc, getFrame(doc, sliver)!, "swatch", LOCAL);
    const [s] = frameChildren(doc, sliver);
    expect(s!.width).toBeLessThanOrEqual(16);
    expect(s!.left - s!.width / 2).toBeGreaterThanOrEqual(6000 - 8);
    expect(s!.left + s!.width / 2).toBeLessThanOrEqual(6000 + 8);
  });
});
