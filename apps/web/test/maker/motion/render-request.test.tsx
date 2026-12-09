/** W3 k: "Render again" in the Make actions reaches the open motion panel of that frame, which starts its own render. */
import { LOCAL, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MotionApi, MotionRenderState } from "@/maker/motion/api";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { requestMotionRender } from "@/maker/motion/render-request";

afterEach(cleanup);

it("the motion panel renders on a request for its frame and ignores requests for other frames", async () => {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: "m_" + "a".repeat(32) }, LOCAL);
  const idle: MotionRenderState = { job: null, output: null, fingerprint: null };
  const api: MotionApi = {
    ensureMake: vi.fn(async () => ({ id: "m_" + "a".repeat(32) }) as never),
    renderState: vi.fn(async () => idle),
    startRender: vi.fn(async () => idle),
    cancelRender: vi.fn(async () => idle),
    poster: vi.fn(),
  };
  render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} api={api} />);
  await waitFor(() => expect(api.renderState).toHaveBeenCalled());
  expect(requestMotionRender("another-frame")).toBe(false);
  expect(api.startRender).not.toHaveBeenCalled();
  let taken = false;
  await act(async () => void (taken = requestMotionRender(id)));
  expect(taken).toBe(true);
  await waitFor(() => expect(api.startRender).toHaveBeenCalledWith("m_" + "a".repeat(32)));
});
