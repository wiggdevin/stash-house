/**
 * Clip panel (Maker-E) in jsdom with a fake api: each state renders, the editor builds a timeline from the frame and
 * saves it, and every button, input and select has a data-testid and an accessible name.
 */
import { LOCAL, addLayer, createCanvasDoc, createFrame, getFrame, setFrameMake } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClipHttpError } from "@/maker/clip/client";
import { itemQueryKey } from "@/canvas/CanvasNode";
import { ClipPanel } from "@/maker/clip/ClipPanel";
import { POLL_MS, POLL_RETRIES } from "@/maker/clip/controller";
import { MakeActions } from "@/maker/MakeActions";
import { MakeActionError, makeActionsApi } from "@/maker/make-actions-api";
import { addPick, clearPicks } from "@/maker/picks";
import { MAKE_ID, fakeApi, job, state, timeline } from "./fixtures";
import { Preview } from "@/maker/clip/Preview";
import { clipSourceKey } from "@stash/schema";

afterEach(cleanup);

const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;

function setup(opts: { makeId?: string; layer?: boolean } = {}) {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "clip", presetId: "clip-wide", x: 0, y: 0 }, LOCAL);
  if (opts.layer)
    addLayer(doc, { frameId: id, width: 640, height: 360, itemId: "u_00000000000000000000000000000c11", itemKind: "image", part: null, media: { root: "store", path: "uploads/a.png" }, mediaKind: "image" }, LOCAL);
  if (opts.makeId) setFrameMake(doc, id, opts.makeId, LOCAL);
  return { doc, frame: getFrame(doc, id)! };
}

/** Every control in the panel has a data-testid and an accessible name. */
function expectNamedControls() {
  const panel = screen.getByTestId("clip-panel");
  const controls = [...panel.querySelectorAll("button, input, select, textarea, a[href], [role=slider], [role=radio], [role=option]")];
  expect(controls.length).toBeGreaterThan(0);
  for (const el of controls) {
    const name = el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent?.trim() || (el.id && panel.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest("label")?.textContent?.trim();
    expect(el.getAttribute("data-testid"), el.outerHTML.slice(0, 120)).toBeTruthy();
    expect(name, el.outerHTML.slice(0, 120)).toBeTruthy();
  }
}

describe("ClipPanel", () => {
  it("blends the fitted segment background and uses export caption metrics in portrait", () => {
    const t = timeline(2);
    t.width = 1080;
    t.height = 1920;
    t.segments[1]!.fit = "contain";
    t.overlays = [{ id: "portrait", text: "Line one\nLine two", startS: 0, endS: 3, fontItemId: null, fontSize: 40, color: "#ffffff", position: "bottom" }];
    const sources = Object.fromEntries(t.segments.map((seg) => [clipSourceKey(seg), { itemId: seg.itemId, part: null, kind: "image" as const, title: "Clip still", url: "/media/still.png", poster: null, width: 300, height: 400, durationS: null, commercialUse: true }]));
    render(<Preview timeline={t} sources={sources} time={1.75} playing={false} />, { wrapper: wrap });
    const media = screen.getByTestId("clip-preview-media");
    const caption = screen.getByTestId("clip-preview-text-portrait");
    expect([media.parentElement?.style.backgroundColor, media.parentElement?.style.opacity]).toEqual(["rgb(14, 14, 14)", "0.5"]);
    expect([caption.style.lineHeight, caption.style.fontWeight]).toEqual(["1.15", "500"]);
    expect(caption.parentElement?.style.padding).toMatch(/cqw$/);
    expect(parseFloat(caption.parentElement!.style.padding)).toBeCloseTo((76 / 1080) * 100, 4);
  });

  it("flushes the clip edit before Save to Made can use the MP4", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    const api = fakeApi(state(1, timeline(2)));
    const ensure = vi.spyOn(makeActionsApi, "ensure").mockResolvedValue({ id: MAKE_ID } as never);
    const save = vi.spyOn(makeActionsApi, "save").mockRejectedValue(new MakeActionError(409, "Render the clip again."));
    const saved = { ...state(2, timeline(2)), timeline: timeline(2) };
    let finishPut!: (value: typeof saved) => void;
    api.save.mockReturnValueOnce(new Promise((resolve) => { finishPut = resolve; }));
    try {
      render(<><ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} /><MakeActions canvasId="c1" doc={doc} frame={frame} /></>, { wrapper: wrap });
      fireEvent.click(await screen.findByTestId("clip-segment-s1"));
      fireEvent.change(screen.getByTestId("clip-seg-duration"), { target: { value: "3" } });
      fireEvent.blur(screen.getByTestId("clip-seg-duration"));
      fireEvent.click(screen.getByTestId("make-save"));
      await act(async () => {});
      expect(save).not.toHaveBeenCalled();
      expect(api.save.mock.calls[0]?.[2].segments[0]?.durationS).toBe(3);
      await act(async () => { finishPut(saved); });
      expect(save).toHaveBeenCalledWith(MAKE_ID, 2);
    } finally {
      finishPut(saved);
      ensure.mockRestore();
      save.mockRestore();
    }
  });

  it("rechecks an unknown render and resumes polling", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    const api = fakeApi(state(1, timeline(2), job("running", 0.4)));
    api.renderState.mockRejectedValue(new Error("offline"));
    vi.useFakeTimers();
    try {
      await act(async () => { render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap }); });
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS * (POLL_RETRIES + 1)); });
      expect(screen.queryByRole("progressbar")).toBeNull();
      api.renderState.mockResolvedValueOnce({ job: job("running", 0.7), output: null });
      api.renderState.mockResolvedValueOnce({ job: job("done", 1), output: null });
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check status" })); });
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("70");
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS); });
      expect(screen.queryByRole("progressbar")).toBeNull();
      expect(screen.getByTestId("clip-render-start")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("offers to start a clip, and says plainly when makes are not built (501)", async () => {
    const { doc, frame } = setup();
    const api = fakeApi(state(0, null));
    api.createMake.mockRejectedValueOnce(new ClipHttpError(501, "Not implemented."));
    render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap });
    expect(await screen.findByTestId("clip-no-make")).toBeTruthy();
    fireEvent.click(screen.getByTestId("clip-create"));
    expect((await screen.findByTestId("clip-create-error")).textContent).toMatch(/cannot be created in this build/);
    expectNamedControls();
  });

  it("ties the frame to the new make", async () => {
    const { doc, frame } = setup();
    const api = fakeApi(state(0, null));
    api.createMake.mockResolvedValueOnce({ id: MAKE_ID } as never);
    render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap });
    fireEvent.click(await screen.findByTestId("clip-create"));
    await waitFor(() => expect(getFrame(doc, frame.id)?.makeId).toBe(MAKE_ID));
    expect(api.createMake).toHaveBeenCalledWith({ canvasId: "c1", frameId: frame.id, title: expect.any(String) });
  });

  it("shows loading, then a retry on a load error", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    const api = fakeApi(state(0, null));
    let fail!: (e: unknown) => void;
    api.get.mockImplementationOnce(() => new Promise((_, rej) => (fail = rej)));
    render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap });
    expect(await screen.findByTestId("clip-loading")).toBeTruthy();
    await act(async () => fail(new ClipHttpError(500, "Store is locked.")));
    expect((await screen.findByTestId("clip-load-error")).textContent).toMatch(/Store is locked/);
    fireEvent.click(screen.getByTestId("clip-retry"));
    expect(await screen.findByTestId("clip-start")).toBeTruthy();
  });

  it("builds the first timeline from the frame's layers and saves it", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID, layer: true });
    const api = fakeApi(state(0, null));
    render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap });
    expect((screen.queryByTestId("clip-start-picks") as HTMLButtonElement | null)?.disabled ?? true).toBe(true);
    fireEvent.click(await screen.findByTestId("clip-start-frame"));
    expect(await screen.findByTestId("clip-editor")).toBeTruthy();
    expect(screen.getByTestId("clip-save-state").getAttribute("data-state")).toBe("pending");
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(api.save.mock.calls[0]![2].segments).toHaveLength(1);
  });

  it("edits a loaded clip: select a segment, add text, undo", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    const api = fakeApi(state(2, timeline(2)));
    render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap });
    fireEvent.click(await screen.findByTestId("clip-segment-s2"));
    expectNamedControls();
    fireEvent.click(screen.getByTestId("clip-add-text"));
    expect(screen.getByTestId("clip-overlay-o1")).toBeTruthy();
    expectNamedControls();
    fireEvent.click(screen.getByTestId("clip-undo"));
    expect(screen.queryByTestId("clip-overlay-o1")).toBeNull();
    expect(screen.getByTestId("clip-render-start").textContent).toMatch(/Render MP4/);
  });

  it("keys: Delete on a button outside the timeline keeps the block; Escape with no selection reaches the host (#176)", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    const api = fakeApi(state(2, timeline(2)));
    const hostKeys: string[] = [];
    render(
      <div onKeyDown={(e) => hostKeys.push(e.key)}>
        <ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />
      </div>,
      { wrapper: wrap },
    );
    fireEvent.click(await screen.findByTestId("clip-segment-s2"));
    const undo = screen.getByTestId("clip-undo");
    fireEvent.keyDown(undo, { key: "Delete" });
    expect(screen.queryByTestId("clip-segment-s2")).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId("clip-segment-s2"), { key: "Delete" });
    expect(screen.queryByTestId("clip-segment-s2")).toBeNull();
    fireEvent.keyDown(screen.getByTestId("clip-editor"), { key: "Escape" });
    expect(hostKeys).toContain("Escape");
  });

  it("shows the conflict banner on a 409 and reloads", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { doc, frame } = setup({ makeId: MAKE_ID });
      const api = fakeApi(state(2, timeline(2)));
      api.save.mockRejectedValueOnce(new ClipHttpError(409, "Someone else changed this clip.", 5));
      render(<ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />, { wrapper: wrap });
      fireEvent.click(await screen.findByTestId("clip-add-text"));
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(await screen.findByTestId("clip-conflict")).toBeTruthy();
      fireEvent.click(screen.getByTestId("clip-reload"));
      await waitFor(() => expect(screen.queryByTestId("clip-conflict")).toBeNull());
      expect(api.get).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ClipPanel controls", () => {
  it("names every control in clip settings, a running render, the output and the recipe plan", async () => {
    const { doc, frame } = setup({ makeId: MAKE_ID });
    const recipeId = "u_00000000000000000000000000000ec1";
    addPick("c1", { itemId: recipeId, role: "component" } as never);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(itemQueryKey(recipeId), { id: recipeId, kind: "recipe", title: "Fast cuts" });
    const s = { ...state(2, timeline(2), job("running", 0.3)), output: { kind: "mp4", media: { root: "store", path: "makes/x/clip/a.mp4" }, width: 1920, height: 1080, bytes: 1_600_000, rev: 1, createdAt: "2026-12-09T00:00:00.000Z", url: "/media/store/makes/x/clip/a.mp4" } } as never;
    const api = fakeApi(s);
    api.renderState.mockImplementation(() => new Promise(() => {}));
    try {
      render(
        <QueryClientProvider client={qc}>
          <ClipPanel canvasId="c1" doc={doc} frame={frame} api={api} />
        </QueryClientProvider>,
      );
      expect(await screen.findByTestId("clip-render-cancel")).toBeTruthy();
      expect(screen.getByTestId("clip-output-download")).toBeTruthy();
      expect(screen.getByTestId("clip-output-stale")).toBeTruthy();
      expect(screen.getByTestId("clip-fps")).toBeTruthy();
      expectNamedControls();
      fireEvent.click(await screen.findByTestId(`clip-recipe-preview-${recipeId}`));
      expect(await screen.findByTestId("clip-recipe-plan")).toBeTruthy();
      expect(await screen.findByText(/Step 1 ·/)).toBeTruthy();
      expect(screen.getByText(/Step 2 skipped:/)).toBeTruthy();
      expectNamedControls();
    } finally {
      clearPicks("c1");
    }
  });
});
