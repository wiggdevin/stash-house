import { LOCAL, addLayer, createCanvasDoc, createFrame, getFrame, setFrameMake } from "@stash/doc";
import { clipSourceKey, type ClipSource } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { ClipHttpError } from "@/maker/clip/client";
import { ClipPanel } from "@/maker/clip/ClipPanel";
import { ClipController, POLL_MS, POLL_RETRIES } from "@/maker/clip/controller";
import { Preview } from "@/maker/clip/Preview";
import { updateSegment } from "@/maker/clip/timeline-edit";
import { NumberField } from "@/maker/clip/ui";
import * as editors from "@/maker/clip/useClip";
import { MakeActions } from "@/maker/MakeActions";
import { MakeActionError, makeActionsApi } from "@/maker/make-actions-api";
import { addPick, clearPicks } from "@/maker/picks";
import { MAKE_ID, fakeApi, job, manualTimers, state, timeline } from "./fixtures";

afterEach(() => { cleanup(); clearPicks("c1"); vi.restoreAllMocks(); });
const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
const setup = (opts: { makeId?: string; layer?: boolean } = {}) => {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "clip", presetId: "clip-wide", x: 0, y: 0 }, LOCAL);
  if (opts.layer) addLayer(doc, { frameId: id, width: 640, height: 360, itemId: "u_00000000000000000000000000000c11", itemKind: "image", part: null, media: { root: "store", path: "uploads/a.png" }, mediaKind: "image" }, LOCAL);
  if (opts.makeId) setFrameMake(doc, id, opts.makeId, LOCAL);
  return { doc, frame: getFrame(doc, id)! };
};
function expectNamedControls() {
  const panel = screen.getByTestId("clip-panel");
  const controls = [...panel.querySelectorAll("button, input, select, textarea, a[href], [role=slider], [role=radio], [role=option]")];
  expect(controls.length).toBeGreaterThan(0);
  for (const el of controls) {
    const name = el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent?.trim() || (el.id && panel.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest("label")?.textContent?.trim();
    expect([el.getAttribute("data-testid"), name].every(Boolean), el.outerHTML.slice(0, 120)).toBe(true);
  }
}

describe("ClipPanel, Preview & NumberField", () => {
  it("renders portrait preview metrics, seeks late video sources, and guards NumberField commits", () => {
    const t = timeline(2); t.width = 1080; t.height = 1920; t.segments[1]!.fit = "contain";
    t.overlays = [{ id: "portrait", text: "Line one\nLine two", startS: 0, endS: 3, fontItemId: null, fontSize: 40, color: "#ffffff", position: "bottom" }];
    const sources = Object.fromEntries(t.segments.map((seg) => [clipSourceKey(seg), { itemId: seg.itemId, part: null, kind: "image" as const, title: "Clip still", url: "/media/still.png", poster: null, width: 300, height: 400, durationS: null, commercialUse: true }]));
    render(<Preview timeline={t} sources={sources} time={1.75} playing={false} />, { wrapper: wrap });
    const [media, caption] = [screen.getByTestId("clip-preview-media"), screen.getByTestId("clip-preview-text-portrait")];
    expect([media.parentElement?.style.backgroundColor, media.parentElement?.style.opacity, caption.style.lineHeight, caption.style.fontWeight]).toEqual(["rgb(14, 14, 14)", "0.5", "1.15", "500"]);
    expect(parseFloat(caption.parentElement!.style.padding)).toBeCloseTo((76 / 1080) * 100, 4);
    cleanup();

    const tv = timeline(1); tv.segments[0]!.inS = 10;
    const { rerender } = render(<Preview timeline={tv} sources={{}} time={0} playing={false} />, { wrapper: wrap });
    expect(screen.getByTestId("clip-preview-media").textContent).toMatch(/Source not available/);
    const vsrc: ClipSource = { itemId: tv.segments[0]!.itemId, part: null, kind: "video", title: "Clip video", url: "/media/v.mp4", poster: null, width: 640, height: 360, durationS: 30, commercialUse: true };
    rerender(<Preview timeline={tv} sources={{ [clipSourceKey(tv.segments[0]!)]: vsrc }} time={0} playing={false} />);
    const vid = screen.getByTestId("clip-preview-media") as HTMLVideoElement;
    expect([vid.tagName, vid.currentTime]).toEqual(["VIDEO", 10]);
    cleanup();

    const onCommit = vi.fn();
    const nf = render(<NumberField label="Duration" value={2.5} onCommit={onCommit} testId="f" />);
    const input = () => screen.getByTestId("f") as HTMLInputElement;
    fireEvent.change(input(), { target: { value: "" } }); fireEvent.blur(input());
    expect([onCommit.mock.calls.length, input().value]).toEqual([0, "2.5"]);
    nf.rerender(<NumberField label="Duration" value={3.3333} onCommit={onCommit} testId="f" />);
    fireEvent.focus(input()); fireEvent.blur(input());
    expect([input().value, onCommit.mock.calls.length]).toEqual(["3.33", 0]);
    fireEvent.change(input(), { target: { value: "4" } }); fireEvent.blur(input());
    expect(onCommit).toHaveBeenCalledWith(4);
  });

  it("handles create-make, load retry, first timeline, edits, keys, and conflict reload", async () => {
    const s1 = setup(); const api1 = fakeApi(state(0, null));
    api1.createMake.mockRejectedValueOnce(new ClipHttpError(501, "Not implemented.")).mockResolvedValueOnce({ id: MAKE_ID } as never);
    render(<ClipPanel canvasId="c1" doc={s1.doc} frame={s1.frame} api={api1} />, { wrapper: wrap });
    fireEvent.click(await screen.findByTestId("clip-create"));
    expect((await screen.findByTestId("clip-create-error")).textContent).toMatch(/cannot be created in this build/);
    expectNamedControls();
    fireEvent.click(screen.getByTestId("clip-create"));
    await waitFor(() => expect(getFrame(s1.doc, s1.frame.id)?.makeId).toBe(MAKE_ID));
    cleanup();

    const s2 = setup({ makeId: MAKE_ID, layer: true }); const api2 = fakeApi(state(0, null));
    let fail!: (e: unknown) => void;
    api2.get.mockImplementationOnce(() => new Promise((_, rej) => (fail = rej)));
    render(<ClipPanel canvasId="c1" doc={s2.doc} frame={s2.frame} api={api2} />, { wrapper: wrap });
    expect(await screen.findByTestId("clip-loading")).toBeTruthy();
    await act(async () => fail(new ClipHttpError(500, "Store is locked.")));
    expect((await screen.findByTestId("clip-load-error")).textContent).toMatch(/Store is locked/);
    fireEvent.click(screen.getByTestId("clip-retry"));
    fireEvent.click(await screen.findByTestId("clip-start-frame"));
    expect((await screen.findByTestId("clip-save-state")).getAttribute("data-state")).toBe("pending");
    await waitFor(() => expect(api2.save).toHaveBeenCalledTimes(1), { timeout: 2000 });
    cleanup();

    const s3 = setup({ makeId: MAKE_ID }); const hostKeys: string[] = [];
    render(<div onKeyDown={(e) => hostKeys.push(e.key)}><ClipPanel canvasId="c1" doc={s3.doc} frame={s3.frame} api={fakeApi(state(2, timeline(2)))} /></div>, { wrapper: wrap });
    fireEvent.click(await screen.findByTestId("clip-segment-s2")); expectNamedControls();
    fireEvent.click(screen.getByTestId("clip-add-text")); expect(screen.getByTestId("clip-overlay-o1")).toBeTruthy(); expectNamedControls();
    fireEvent.click(screen.getByTestId("clip-undo")); expect(screen.queryByTestId("clip-overlay-o1")).toBeNull();
    fireEvent.click(screen.getByTestId("clip-segment-s2"));
    fireEvent.keyDown(screen.getByTestId("clip-undo"), { key: "Delete" }); expect(screen.queryByTestId("clip-segment-s2")).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("clip-segment-s2"), { key: "Delete" }); expect(screen.queryByTestId("clip-segment-s2")).toBeNull();
    fireEvent.keyDown(screen.getByTestId("clip-editor"), { key: "Escape" }); expect(hostKeys).toContain("Escape");
    cleanup();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const s4 = setup({ makeId: MAKE_ID }); const api4 = fakeApi(state(2, timeline(2)));
      api4.save.mockRejectedValueOnce(new ClipHttpError(409, "Someone else changed this clip.", 5));
      render(<ClipPanel canvasId="c1" doc={s4.doc} frame={s4.frame} api={api4} />, { wrapper: wrap });
      fireEvent.click(await screen.findByTestId("clip-add-text"));
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(await screen.findByTestId("clip-conflict")).toBeTruthy();
      fireEvent.click(screen.getByTestId("clip-reload"));
      await waitFor(() => expect(screen.queryByTestId("clip-conflict")).toBeNull());
      expect(api4.get).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("flushes edits before Save to Made, rechecks unknown renders, and names controls in running/recipe states", async () => {
    const s1 = setup({ makeId: MAKE_ID }); const api1 = fakeApi(state(1, timeline(2)));
    vi.spyOn(makeActionsApi, "ensure").mockResolvedValue({ id: MAKE_ID } as never);
    const save = vi.spyOn(makeActionsApi, "save").mockRejectedValue(new MakeActionError(409, "Render the clip again."));
    const saved = { ...state(2, timeline(2)), timeline: timeline(2) };
    let finishPut!: (v: typeof saved) => void;
    api1.save.mockReturnValueOnce(new Promise((r) => (finishPut = r)));
    render(<><ClipPanel canvasId="c1" doc={s1.doc} frame={s1.frame} api={api1} /><MakeActions canvasId="c1" doc={s1.doc} frame={s1.frame} /></>, { wrapper: wrap });
    fireEvent.click(await screen.findByTestId("clip-segment-s1"));
    fireEvent.change(screen.getByTestId("clip-seg-duration"), { target: { value: "3" } }); fireEvent.blur(screen.getByTestId("clip-seg-duration"));
    fireEvent.click(screen.getByTestId("make-save")); await act(async () => {});
    expect([save.mock.calls.length, api1.save.mock.calls[0]?.[2].segments[0]?.durationS]).toEqual([0, 3]);
    await act(async () => finishPut(saved));
    expect(save).toHaveBeenCalledWith(MAKE_ID, 2);
    cleanup();

    const s2 = setup({ makeId: MAKE_ID }); const api2 = fakeApi(state(1, timeline(2), job("running", 0.4)));
    api2.renderState.mockRejectedValue(new Error("offline"));
    vi.useFakeTimers();
    try {
      await act(async () => { render(<ClipPanel canvasId="c1" doc={s2.doc} frame={s2.frame} api={api2} />, { wrapper: wrap }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * (POLL_RETRIES + 1)); });
      expect(screen.queryByRole("progressbar")).toBeNull();
      api2.renderState.mockResolvedValueOnce({ job: job("running", 0.7), output: null }).mockResolvedValueOnce({ job: job("done", 1), output: null });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check status" })); });
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("70");
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
      expect(screen.getByTestId("clip-render-start")).toBeTruthy();
    } finally { vi.useRealTimers(); }
    cleanup();

    const s3 = setup({ makeId: MAKE_ID }); const recipeId = "u_00000000000000000000000000000ec1";
    addPick("c1", { itemId: recipeId, role: "component" } as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(itemQueryKey(recipeId), { id: recipeId, kind: "recipe", title: "Fast cuts" });
    const st = { ...state(2, timeline(2), job("running", 0.3)), output: { kind: "mp4", media: { root: "store", path: "makes/x/clip/a.mp4" }, width: 1920, height: 1080, bytes: 1_600_000, rev: 1, createdAt: "2026-12-09T00:00:00.000Z", url: "/media/store/makes/x/clip/a.mp4" } } as never;
    const api3 = fakeApi(st); api3.renderState.mockImplementation(() => new Promise(() => {}));
    render(<QueryClientProvider client={qc}><ClipPanel canvasId="c1" doc={s3.doc} frame={s3.frame} api={api3} /></QueryClientProvider>);
    expect(await screen.findByTestId("clip-render-cancel")).toBeTruthy();
    expect([screen.getByTestId("clip-output-download"), screen.getByTestId("clip-output-stale"), screen.getByTestId("clip-fps")].every(Boolean)).toBe(true);
    expectNamedControls();
    fireEvent.click(await screen.findByTestId(`clip-recipe-preview-${recipeId}`));
    expect([await screen.findByTestId("clip-recipe-plan"), await screen.findByText(/Step 1 ·/), screen.getByText(/Step 2 skipped:/)].every(Boolean)).toBe(true);
    expectNamedControls();
  });

  it("runs the segment actions from one menu and keeps Escape inside it", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={fakeApi(state(2, timeline(3)))} />, { wrapper: wrap });
    const order = () => within(screen.getByRole("listbox", { name: "Segments" })).getAllByRole("option").map((el) => el.getAttribute("data-testid")!.replace("clip-segment-", ""));
    const trigger = () => screen.getByTestId("clip-seg-menu"), item = (name: string) => screen.getByRole("menuitem", { name });
    const open = () => fireEvent.keyDown(trigger(), { key: "Enter" });
    fireEvent.click(await screen.findByTestId("clip-segment-s1"));
    expect([trigger().getAttribute("aria-label"), screen.queryByTestId("clip-seg-later")]).toEqual(["Segment actions", null]);

    open();
    expect([item("Move earlier"), item("Move later"), item("Duplicate segment"), item("Remove segment")].map((el) => [el.getAttribute("data-testid"), el.getAttribute("aria-disabled")]))
      .toEqual([["clip-seg-earlier", "true"], ["clip-seg-later", null], ["clip-seg-duplicate", null], ["clip-seg-remove", null]]);
    fireEvent.click(item("Move earlier")); expect(order()).toEqual(["s1", "s2", "s3"]);
    fireEvent.click(item("Move later")); expect(order()).toEqual(["s2", "s1", "s3"]);
    fireEvent.keyDown(item("Move later"), { key: "Enter" }); expect(order()).toEqual(["s2", "s3", "s1"]);
    expect([item("Move later").getAttribute("aria-disabled"), screen.getByRole("region", { name: "Segment 3" })]).toEqual(["true", expect.anything()]);
    fireEvent.click(item("Move earlier")); expect(order()).toEqual(["s2", "s1", "s3"]);

    fireEvent.keyDown(item("Move earlier"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByTestId("clip-segment-s1").getAttribute("aria-selected")).toBe("true");

    open(); fireEvent.click(item("Move earlier")); expect(order()).toEqual(["s1", "s2", "s3"]);
    fireEvent.keyDown(item("Move later"), { key: "z", ctrlKey: true }); expect(order()).toEqual(["s2", "s1", "s3"]);
    const field = screen.getByTestId("clip-seg-duration");
    fireEvent.pointerDown(field); field.focus();
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(document.activeElement).toBe(field);
    fireEvent.pointerDown(trigger(), { button: 0, ctrlKey: false }); fireEvent.click(item("Duplicate segment"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect([order().length, order()[0], order()[1], order()[3]]).toEqual([4, "s2", "s1", "s3"]);
    open(); fireEvent.click(item("Remove segment"));
    expect([order().includes("s1"), order().length, screen.queryByTestId("clip-seg-menu")]).toEqual([false, 3, null]);
    expect(screen.getByRole("region", { name: "Clip" })).toBeTruthy();
  });

  it.each(["pending", "conflict"])("Save to Made explains how to reload a conflicted clip starting in %s", async (start) => {
    const { doc, frame } = setup({ makeId: MAKE_ID }); const initial = state(3, timeline(2)); const api = fakeApi(initial);
    const editor = new ClipController(MAKE_ID, api, manualTimers());
    await editor.load(); editor.edit((t) => (t ? updateSegment(t, "s1", { durationS: 3 }) : null));
    api.save.mockRejectedValueOnce(new ClipHttpError(409, "The clip changed.", 9));
    if (start === "conflict") await editor.flush();
    expect(editor.get().save).toBe(start);
    vi.spyOn(editors, "clipEditor").mockReturnValue(editor);
    vi.spyOn(makeActionsApi, "ensure").mockResolvedValue({ ...initial.make, frameId: frame.id } as never);
    const save = vi.spyOn(makeActionsApi, "save");
    render(<MakeActions canvasId="c1" doc={doc} frame={frame} />, { wrapper: wrap });
    fireEvent.click(screen.getByTestId("make-save"));
    const error = await screen.findByTestId("make-actions-error");
    expect([editor.get().save, await editor.flush(), save.mock.calls.length, error.textContent]).toEqual(["conflict", null, 0, expect.stringMatching(/changed.*reload/i)]);
  });
});
