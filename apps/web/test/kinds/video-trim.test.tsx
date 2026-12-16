/**
 * Audit 2026-12-15 (wave 2): trimmed playback in Player and the trim fields on the canvas video sheet.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasItemNode } from "@stash/schema";
import { Player } from "@/kinds/shared/player";
import { VideoLikeSheet } from "@/kinds/shared/video-sheet";
import { FIXTURES, nodeFor } from "./helpers";

let play: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const video = () => screen.getByTestId("t-video") as HTMLVideoElement;
const paused = (el: HTMLVideoElement, v: boolean) => Object.defineProperty(el, "paused", { value: v, configurable: true });
const ended = (el: HTMLVideoElement, v: boolean) => Object.defineProperty(el, "ended", { value: v, configurable: true });

describe("Player trim", () => {
  it("Play after a non-looping clip stops at trim-out starts again from trim-in", () => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop={false} muted trimIn={1} trimOut={3} testIdPrefix="t" />);
    const el = video();
    el.currentTime = 3.1;
    fireEvent.timeUpdate(el);
    paused(el, true);
    fireEvent.click(screen.getByTestId("t-play"));
    expect(el.currentTime).toBe(1);
    expect(play).toHaveBeenCalled();
  });

  it("Play after a clip ended with no trim-out starts again from trim-in", () => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop={false} muted trimIn={2} testIdPrefix="t" />);
    const el = video();
    el.currentTime = 10;
    paused(el, true);
    ended(el, true);
    fireEvent.click(screen.getByTestId("t-play"));
    expect(el.currentTime).toBe(2);
  });

  it("a looping clip with only trim-in does not use the native loop and restarts at trim-in when it ends", () => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop muted trimIn={5} testIdPrefix="t" />);
    const el = video();
    expect(el.loop).toBe(false);
    el.currentTime = 10;
    fireEvent.ended(el);
    expect(el.currentTime).toBe(5);
    expect(play).toHaveBeenCalled();
  });

  it("a looping clip whose trim-out is past its end restarts at trim-in when it ends", () => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop muted trimOut={99} testIdPrefix="t" />);
    const el = video();
    el.currentTime = 10;
    fireEvent.ended(el);
    expect(el.currentTime).toBe(0);
    expect(play).toHaveBeenCalled();
  });

  it("an untrimmed loop keeps the native loop", () => {
    render(<Player src="/media/x.mp4" poster={null} title="Clip" loop muted testIdPrefix="t" />);
    expect(video().loop).toBe(true);
  });
});

/** The sheet with its view writes merged back into the node, as the canvas does. */
function Harness({ initial, writes }: { initial: Record<string, unknown>; writes: Record<string, unknown>[] }) {
  const [node, setNode] = useState<CanvasItemNode>(() => nodeFor(FIXTURES.video, initial));
  return (
    <VideoLikeSheet
      kind="video"
      title="Clip"
      node={node}
      screenWidth={600}
      onViewChange={(view) => {
        writes.push(view);
        setNode((n) => {
          const next = { ...n, ...view } as Record<string, unknown>;
          for (const [k, v] of Object.entries(view)) if (v === undefined) delete next[k];
          return next as CanvasItemNode;
        });
      }}
      src="/media/x.mp4"
      poster={null}
      chapters={[]}
      durationS={20}
      defaultLoop
    />
  );
}

describe("video sheet trim fields", () => {
  it("typing 12 into Trim out with Trim in at 5 keeps each keystroke and stores 12", () => {
    const writes: Record<string, unknown>[] = [];
    render(<Harness initial={{ viewTrimIn: 5 }} writes={writes} />);
    const out = screen.getByTestId("video-trim-out") as HTMLInputElement;
    fireEvent.focus(out);
    fireEvent.change(out, { target: { value: "1" } });
    expect(out.value).toBe("1");
    fireEvent.change(out, { target: { value: "12" } });
    expect(out.value).toBe("12");
    expect(writes.at(-1)).toEqual({ viewTrimOut: 12 });
  });

  it("an empty Trim out clears the trim when the field is left", () => {
    const writes: Record<string, unknown>[] = [];
    render(<Harness initial={{ viewTrimOut: 8 }} writes={writes} />);
    const out = screen.getByTestId("video-trim-out") as HTMLInputElement;
    fireEvent.focus(out);
    fireEvent.change(out, { target: { value: "" } });
    expect(writes).toEqual([]); // emptied mid-edit: not cleared yet
    fireEvent.blur(out);
    expect(writes.at(-1)).toEqual({ viewTrimOut: undefined });
    expect(out.value).toBe("");
  });

  it("Trim in at or past Trim out is not stored, and blur shows the stored value again", () => {
    const writes: Record<string, unknown>[] = [];
    render(<Harness initial={{ viewTrimIn: 1, viewTrimOut: 4 }} writes={writes} />);
    const tin = screen.getByTestId("video-trim-in") as HTMLInputElement;
    fireEvent.focus(tin);
    fireEvent.change(tin, { target: { value: "8" } });
    expect(writes.some((w) => w.viewTrimIn === 8)).toBe(false);
    fireEvent.blur(tin);
    expect(tin.value).toBe("1");
  });
});
