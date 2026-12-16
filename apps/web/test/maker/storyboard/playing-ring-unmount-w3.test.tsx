/** Audit 2026-12-15 wave 3 (astra-maker-rest-r1-7): deselecting a playing storyboard clears the amber playing mark. */
import { createCanvasDoc, createFrame, getFrame, joinMake, LOCAL, setFrameMake, setShot } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Panel } from "@/maker/panels/storyboard";
import { boardView } from "@/maker/storyboard/store";

const MAKE = "m_" + "7".repeat(32);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 })));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = function () {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("storyboard playing mark after the panel closes", () => {
  it("is cleared when the panel unmounts during playback", async () => {
    const doc = createCanvasDoc();
    const ids = [0, 1].map((i) => {
      const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: i * 2400, y: 0, name: `Shot ${i + 1}` }, LOCAL);
      if (i === 0) setFrameMake(doc, id, MAKE, LOCAL);
      else joinMake(doc, id, MAKE, i, LOCAL);
      setShot(doc, id, { shotDurationS: 2 }, LOCAL);
      return id;
    });
    const StoryboardPanel = Panel!;
    const r = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <StoryboardPanel canvasId="c-sb" doc={doc} frame={getFrame(doc, ids[0]!)!} selectedNodeIds={[ids[0]!]} />
      </QueryClientProvider>,
    );
    fireEvent.click(await screen.findByTestId("sb-play"));
    await waitFor(() => expect(boardView(MAKE).playingId).not.toBeNull());
    r.unmount();
    expect(boardView(MAKE)).toMatchObject({ playing: false, playingId: null });
  });
});
