/** Motion panel bugs from the 2026-12-15 audit: a double-clicked Render MP4, and state carried to another frame. */
import { LOCAL, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MotionHttpError, type MotionApi, type MotionRenderState } from "@/maker/motion/api";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { Panel as MotionMakerPanel } from "@/maker/panels/motion";

const Panel = MotionMakerPanel!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const MAKE = "m_" + "a".repeat(32);
const job = (status: "running" | "done") => ({ id: "r_" + "b".repeat(32), makeId: MAKE, status, progress: 0.2, error: null, createdAt: "t", updatedAt: "t" });

it("a double-clicked Render MP4 starts one render and shows its progress, not a 429 (MotionPanel.tsx:114)", async () => {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: MAKE }, LOCAL);
  const running = { job: job("running"), output: null, fingerprint: null } as unknown as MotionRenderState;
  let answer!: (s: MotionRenderState) => void;
  let starts = 0;
  const api: MotionApi = {
    ensureMake: vi.fn(async () => ({ id: MAKE }) as never),
    renderState: vi.fn(async () => (starts ? running : ({ job: null, output: null, fingerprint: null } as MotionRenderState))),
    // The first start answers 202 later; a second start while it runs is refused like the route does.
    startRender: vi.fn(() => (++starts === 1 ? new Promise<MotionRenderState>((r) => (answer = r)) : Promise.reject(new MotionHttpError(429, "a render is already running")))),
    cancelRender: vi.fn(),
    poster: vi.fn(),
  };
  render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} api={api} />);
  const start = await screen.findByTestId("motion-render-start");
  fireEvent.click(start);
  fireEvent.click(start);
  await waitFor(() => expect(api.startRender).toHaveBeenCalled());
  await act(async () => answer(running));
  await screen.findByRole("progressbar");
  expect(screen.queryByTestId("motion-render-error")).toBeNull();
  expect(api.startRender).toHaveBeenCalledTimes(1);
});

it("selecting another motion frame does not carry the last frame's error or status (panels/motion.tsx:7)", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } })));
  const doc = createCanvasDoc();
  const a = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, name: "A" }, LOCAL);
  const b = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 4000, y: 0, name: "B" }, LOCAL);
  const view = render(<Panel canvasId="c" doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
  fireEvent.click(await screen.findByTestId("motion-render-start"));
  await screen.findByTestId("motion-render-error");
  expect(screen.getByTestId("motion-status").textContent).toBeTruthy();
  view.rerender(<Panel canvasId="c" doc={doc} frame={getFrame(doc, b)!} selectedNodeIds={[b]} />);
  await screen.findByLabelText("Motion: B");
  expect(screen.queryByTestId("motion-render-error")).toBeNull();
  expect(screen.queryByTestId("motion-status")).toBeNull();
});
