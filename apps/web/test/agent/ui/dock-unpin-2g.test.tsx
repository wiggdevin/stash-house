/**
 * Unpin without the one-frame jump (slice 2G; dock.md §12 Must 8). The thread slot's height must be its final number
 * in the DOM at the commit that unpins, before the panel's layout FLIP measures; an "auto" height then a tween made the
 * FLIP scale from the wrong box (panel top 12 → −34 for a frame). The per-frame proof in a real browser is in
 * docs/qa/design-companion/2g/README.md; this pins the commit-time rule.
 */
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { renderLayer } from "./layer";
import { json, mockFetch } from "./helpers";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("unpin (slice 2G)", () => {
  it("gives the thread slot its final pixel height in the same commit, and keeps it", async () => {
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    await screen.findByTestId("agent-dock");
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.click(await screen.findByTestId("agent-pin"));
    await waitFor(() => expect(screen.getByTestId("agent-dock").dataset.pinned).toBe("true"));
    expect(screen.getByTestId("agent-slot").style.height).not.toMatch(/px$/);

    // Record the slot's inline height at every style write from the unpin commit on.
    const seen: string[] = [];
    const slot = screen.getByTestId("agent-slot");
    const mo = new MutationObserver(() => seen.push(slot.style.height));
    mo.observe(slot, { attributes: true, attributeFilter: ["style"] });
    act(() => {
      fireEvent.click(screen.getByTestId("agent-pin"));
    });
    // Synchronously after the commit: a number, not "auto".
    expect(screen.getByTestId("agent-dock").dataset.pinned).toBeUndefined();
    expect(slot.style.height).toMatch(/^\d+(\.\d+)?px$/);
    const final = slot.style.height;
    await new Promise((r) => setTimeout(r, 600));
    mo.disconnect();
    expect(slot.style.height).toBe(final);
    expect(seen.filter((h) => h === "auto")).toEqual([]);
  });
});
