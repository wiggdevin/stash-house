/** Clip panel controls, audit wave 3 (2026-12-15): number fields commit only what was typed; the preview seeks a late video. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { clipSourceKey, type ClipSource } from "@stash/schema";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Preview } from "@/maker/clip/Preview";
import { NumberField } from "@/maker/clip/ui";
import { timeline } from "./fixtures";

afterEach(cleanup);

const wrap = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

describe("NumberField (audit wave 3)", () => {
  it("clearing the field and leaving it commits nothing and shows the value again (opus-maker-media-r3-1)", () => {
    const onCommit = vi.fn();
    render(<NumberField label="Duration" value={2.5} onCommit={onCommit} testId="f" />);
    const input = screen.getByTestId("f") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input.value).toBe("2.5");
  });

  it("focusing and leaving a field that shows a rounded value commits nothing (opus-maker-media-r3-2)", () => {
    const onCommit = vi.fn();
    render(<NumberField label="Duration" value={3.3333} onCommit={onCommit} testId="f" />);
    const input = screen.getByTestId("f") as HTMLInputElement;
    expect(input.value).toBe("3.33");
    fireEvent.focus(input);
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "4" } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith(4);
  });
});

describe("Preview (audit wave 3)", () => {
  it("seeks a trimmed video to its trimIn when its source arrives after the first render (astra-maker-media-r1-4)", () => {
    const t = timeline(1);
    t.segments[0]!.inS = 10;
    const { rerender } = render(<Preview timeline={t} sources={{}} time={0} playing={false} />, { wrapper: wrap });
    expect(screen.getByTestId("clip-preview-media").textContent).toMatch(/Source not available/);
    const src: ClipSource = { itemId: t.segments[0]!.itemId, part: null, kind: "video", title: "Clip video", url: "/media/v.mp4", poster: null, width: 640, height: 360, durationS: 30, commercialUse: true };
    rerender(<Preview timeline={t} sources={{ [clipSourceKey(t.segments[0]!)]: src }} time={0} playing={false} />);
    const video = screen.getByTestId("clip-preview-media") as HTMLVideoElement;
    expect(video.tagName).toBe("VIDEO");
    expect(video.currentTime).toBe(10);
  });
});
