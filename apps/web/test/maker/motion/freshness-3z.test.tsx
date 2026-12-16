/**
 * 3z WARN 8: the motion render's freshness is explicit before Save is pressed. The panel says "No render yet",
 * "Render is out of date" or "Render is current" by the Render button; Save to Made is disabled with the reason until
 * the render is current; an old file reads "Previous render" / "Download previous MP4". An MP4 with no fingerprint
 * (rendered before fingerprints) is not current.
 */
import { LOCAL, createCanvasDoc, createFrame, frameChildren, getFrame } from "@stash/doc";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MotionApi, MotionRenderState } from "@/maker/motion/api";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MakeActions } from "@/maker/MakeActions";

afterEach(cleanup);

const OUT = { url: "/api/files/x.mp4", width: 1920, height: 1080, bytes: 1000, mime: "video/mp4" };

function setup(state: (fp: string) => MotionRenderState) {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: "m_" + "a".repeat(32) }, LOCAL);
  const frame = getFrame(doc, id)!;
  const fp = motionFingerprint(frame, frameChildren(doc, id));
  const s = state(fp);
  const api: MotionApi = {
    ensureMake: vi.fn(async () => ({ id: "m_" + "a".repeat(32) }) as never),
    renderState: vi.fn(async () => s),
    startRender: vi.fn(async () => s),
    cancelRender: vi.fn(async () => s),
    poster: vi.fn(),
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MotionPanel canvasId="c" doc={doc} frame={frame} selectedNodeIds={[id]} api={api} />
      <MakeActions canvasId="c" doc={doc} frame={frame} />
    </QueryClientProvider>,
  );
  return { api };
}

const save = () => screen.getByTestId("make-save") as HTMLButtonElement;

describe("3z WARN 8: motion render freshness before Save", () => {
  it("no render yet: Save explains why it waits and only the sticky bar offers Render MP4", async () => {
    setup(() => ({ job: null, output: null, fingerprint: null }) as never);
    await waitFor(() => expect(screen.getByTestId("motion-render-freshness").textContent).toBe("No render yet"));
    await waitFor(() => expect(save().disabled).toBe(true)); // the panel publishes freshness in an effect; Save reads it one tick later
    expect(screen.getByTestId("make-save-waits").textContent).toBe("Render an MP4 before saving.");
    expect(save().getAttribute("aria-describedby")).toBe(screen.getByTestId("make-save-waits").id);
    expect(screen.getByRole("button", { name: /^Render MP4/ })).toBe(screen.getByTestId("motion-render-start"));
  });

  it("an out-of-date render: Previous render, Download previous MP4, Save waits with Render again", async () => {
    setup(() => ({ job: null, output: OUT, fingerprint: "other" }) as never);
    await waitFor(() => expect(screen.getByTestId("motion-render-freshness").textContent).toBe("Render is out of date"));
    expect(screen.getByText("Previous render")).toBeTruthy();
    expect(screen.getByTestId("motion-output-download").textContent).toContain("Download previous MP4");
    await waitFor(() => expect(save().disabled).toBe(true)); // the panel publishes freshness in an effect; Save reads it one tick later
    expect(screen.getByTestId("make-render-first").textContent).toBe("Render again");
  });

  it("a legacy MP4 with no fingerprint is not current", async () => {
    setup(() => ({ job: null, output: OUT, fingerprint: null }) as never);
    await waitFor(() => expect(screen.getByTestId("motion-render-freshness").textContent).toBe("Render is out of date"));
    await waitFor(() => expect(save().disabled).toBe(true)); // the panel publishes freshness in an effect; Save reads it one tick later
  });

  it("a current render: the badge says so and Save is on", async () => {
    setup((fp) => ({ job: null, output: OUT, fingerprint: fp }) as never);
    await waitFor(() => expect(screen.getByTestId("motion-render-freshness").textContent).toBe("Render is current"));
    expect(save().disabled).toBe(false);
    expect(screen.queryByTestId("make-save-waits")).toBeNull();
    expect(screen.getByText("Latest render")).toBeTruthy();
  });
});
