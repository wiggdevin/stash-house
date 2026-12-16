/**
 * Bug audit 2026-12-15, wave 3 (canvas-doc batch): maker-canvas findings. Each test names its finding id. Fixture ids
 * and names are synthetic.
 */
import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, rename, SERVER } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { NumField, TextField } from "@/maker-canvas/fields";
import { insertIntoFrame } from "@/maker-canvas/insert";

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 }))));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.stash;
});

describe("astra-maker-canvas-genui-r1-0: the edited frame panned out of view", () => {
  it("keeps the text editor and its draft while the frame is culled", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const text = addText(doc, { frameId: frame, text: "Before", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const noop = () => undefined;
    const layer = (view: { left: number; top: number; right: number; bottom: number }) => (
      <FrameLayer
        frames={[getFrame(doc, frame)!]}
        childrenOf={new Map([[frame, frameChildren(doc, frame)]])}
        selected={new Set([text])}
        zoom={1}
        view={view}
        editingId={text}
        dropTargetId={null}
        guides={[]}
        onNodeDown={noop}
        onResizeDown={noop}
        onEditText={noop}
        onCommitText={noop}
        onCancelEdit={noop}
      />
    );
    const near = { left: -2000, top: -2000, right: 2000, bottom: 2000 };
    const far = { left: 50_000, top: 50_000, right: 52_000, bottom: 52_000 };
    const { rerender } = render(layer(near));
    fireEvent.change(screen.getByTestId(`maker-text-editor-${text}`), { target: { value: "Draft" } });
    rerender(layer(far));
    rerender(layer(near));
    const editor = screen.queryByTestId(`maker-text-editor-${text}`) as HTMLTextAreaElement | null;
    expect(editor?.value).toBe("Draft");
  });
});

describe("astra-maker-canvas-genui-r1-2: blurring an untouched frame-name input", () => {
  it("keeps a peer's rename made while the input was open", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Draft" }, LOCAL);
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 0.25 }} />
      </QueryClientProvider>,
    );
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Rename frame Draft" }));
    const input = within(screen.getByTestId("maker-inspector")).getByLabelText("Frame name") as HTMLInputElement;
    act(() => rename(doc, frame, "Approved", SERVER));
    fireEvent.blur(input);
    expect(getFrame(doc, frame)!.name).toBe("Approved");
  });
});

describe("opus-maker-canvas-genui-r2-0: a remote change while an Inspector field holds a draft", () => {
  it("NumField keeps a typed draft, commits it, and still follows remote values when untouched", () => {
    const commits: number[] = [];
    const field = (value: number) => <NumField id="syn-x" label="X" value={value} min={-1000} max={1000} onCommit={(v) => commits.push(v)} />;
    const { rerender } = render(field(10));
    const input = screen.getByTestId("syn-x") as HTMLInputElement;
    rerender(field(20));
    expect(input.value).toBe("20");
    fireEvent.change(input, { target: { value: "420" } });
    rerender(field(50));
    expect(input.value).toBe("420");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(commits).toEqual([420]);
    rerender(field(420));
    rerender(field(30));
    expect(input.value).toBe("30");
  });
  it("TextField keeps a typed draft and commits it", () => {
    const commits: string[] = [];
    const field = (value: string) => <TextField id="syn-name" label="Name" value={value} max={100} onCommit={(v) => commits.push(v)} />;
    const { rerender } = render(field("A"));
    const input = screen.getByTestId("syn-name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Mine" } });
    rerender(field("Theirs"));
    expect(input.value).toBe("Mine");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(commits).toEqual(["Mine"]);
    rerender(field("Mine"));
    rerender(field("Later"));
    expect(input.value).toBe("Later");
  });
});

describe("Astra review WARN 2: a draft against a peer's change", () => {
  const renderText = (commits: string[]) => {
    const field = (value: string) => <TextField id="syn-name" label="Name" value={value} max={100} onCommit={(v) => commits.push(v)} />;
    const r = render(field("A"));
    return { input: screen.getByTestId("syn-name") as HTMLInputElement, rerender: (v: string) => r.rerender(field(v)) };
  };
  it("a blur after a peer's change keeps theirs and says why; Enter then replaces it", () => {
    const commits: string[] = [];
    const { input, rerender } = renderText(commits);
    fireEvent.change(input, { target: { value: "Mine" } });
    rerender("Theirs");
    fireEvent.blur(input);
    expect(commits).toEqual([]);
    expect(input.value).toBe("Mine");
    expect(screen.getByTestId("syn-name-conflict").textContent).toMatch(/someone else/i);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(commits).toEqual(["Mine"]);
    expect(screen.queryByTestId("syn-name-conflict")).toBeNull();
  });
  it("Escape takes theirs", () => {
    const commits: string[] = [];
    const { input, rerender } = renderText(commits);
    fireEvent.change(input, { target: { value: "Mine" } });
    rerender("Theirs");
    fireEvent.blur(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("Theirs");
    expect(commits).toEqual([]);
    expect(screen.queryByTestId("syn-name-conflict")).toBeNull();
  });
  it("a draft typed back to where it began does not write over a peer's change", () => {
    const commits: string[] = [];
    const { input, rerender } = renderText(commits);
    fireEvent.change(input, { target: { value: "Mine" } });
    rerender("Theirs");
    fireEvent.change(input, { target: { value: "A" } });
    fireEvent.blur(input);
    expect(commits).toEqual([]);
    expect(input.value).toBe("Theirs");
    const nums: number[] = [];
    const field = (value: number) => <NumField id="syn-w" label="W" value={value} min={0} max={1000} onCommit={(v) => nums.push(v)} />;
    const r = render(field(10));
    const w = screen.getByTestId("syn-w") as HTMLInputElement;
    fireEvent.change(w, { target: { value: "40" } });
    r.rerender(field(70));
    fireEvent.change(w, { target: { value: "10" } });
    fireEvent.blur(w);
    expect(nums).toEqual([]);
    expect(w.value).toBe("70");
  });
  it("a blur with no peer change commits as before", () => {
    const commits: number[] = [];
    render(<NumField id="syn-w" label="W" value={10} min={0} max={1000} onCommit={(v) => commits.push(v)} />);
    const input = screen.getByTestId("syn-w") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "40" } });
    fireEvent.blur(input);
    expect(commits).toEqual([40]);
    expect(screen.queryByTestId("syn-w-conflict")).toBeNull();
  });
  it("a NumField blur after a peer's change does not write", () => {
    const commits: number[] = [];
    const field = (value: number) => <NumField id="syn-w" label="W" value={value} min={0} max={1000} onCommit={(v) => commits.push(v)} />;
    const { rerender } = render(field(10));
    const input = screen.getByTestId("syn-w") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "40" } });
    rerender(field(70));
    fireEvent.blur(input);
    expect(commits).toEqual([]);
    expect(screen.getByTestId("syn-w-conflict")).toBeTruthy();
  });
  it("a draft typed for one layer does not follow the selection onto another", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    const a = addText(doc, { frameId: frame, text: "A", x: 100, y: 100, width: 480, height: 110 }, LOCAL);
    const b = addText(doc, { frameId: frame, text: "B", x: 100, y: 600, width: 480, height: 110 }, LOCAL);
    renderCanvas(doc);
    const pick = (id: string) => {
      fireEvent.pointerDown(screen.getByTestId(`maker-node-${id}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    };
    pick(a);
    fireEvent.change(screen.getByTestId("maker-text-size"), { target: { value: "333" } });
    pick(b);
    const size = (doc.getMap("artboards").get(b) as { get(k: string): unknown }).get("fontSize");
    expect((screen.getByTestId("maker-text-size") as HTMLInputElement).value).toBe(String(size));
  });
});

describe("Astra review NIT 5: an untouched frame name with surrounding spaces", () => {
  it("does not write its trimmed self over a peer's rename on blur", () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0, name: "Board" }, LOCAL);
    (doc.getMap("artboards").get(frame) as { set(k: string, v: unknown): void }).set("name", " Draft ");
    renderCanvas(doc);
    fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
    fireEvent.click(screen.getByRole("button", { name: /Rename frame/ }));
    const input = within(screen.getByTestId("maker-inspector")).getByLabelText("Frame name") as HTMLInputElement;
    expect(input.value).toBe(" Draft ");
    act(() => rename(doc, frame, "Approved", SERVER));
    fireEvent.blur(input);
    expect(getFrame(doc, frame)!.name).toBe("Approved");
  });
});

function renderCanvas(doc: ReturnType<typeof createCanvasDoc>) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={{ width: 1000, height: 800 }} initialViewport={{ x: 500, y: 400, zoom: 0.25 }} />
    </QueryClientProvider>,
  );
}

describe("astra-maker-canvas-genui-r1-6: Inspector swatches in a square frame", () => {
  it("keeps every inserted swatch inside the frame", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 1080, height: 1080, name: "Syn square" }, LOCAL);
    for (let i = 0; i < 12; i++) insertIntoFrame(doc, getFrame(doc, id)!, "swatch", LOCAL);
    const f = getFrame(doc, id)!;
    for (const s of frameChildren(doc, id)) {
      const right = s.left + s.width / 2 - (f.left - f.width / 2);
      expect(right).toBeLessThanOrEqual(f.width);
    }
  });
  it("keeps eight to a row in a wide frame", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 1920, height: 1080, name: "Syn wide" }, LOCAL);
    for (let i = 0; i < 9; i++) insertIntoFrame(doc, getFrame(doc, id)!, "swatch", LOCAL);
    const tops = frameChildren(doc, id).map((s) => s.top);
    expect(tops.filter((t) => t === tops[0]).length).toBe(8);
  });
  it("sizes a swatch to fit a 16 px wide frame (Astra review NIT 4)", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "ad", presetId: "custom", x: 0, y: 0, width: 16, height: 400, name: "Syn sliver" }, LOCAL);
    insertIntoFrame(doc, getFrame(doc, id)!, "swatch", LOCAL);
    const [s] = frameChildren(doc, id);
    expect(s!.width).toBeLessThanOrEqual(16);
    expect(s!.left - s!.width / 2).toBeGreaterThanOrEqual(-8);
    expect(s!.left + s!.width / 2).toBeLessThanOrEqual(8);
  });
});
