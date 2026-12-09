/**
 * Narrow after the verify round (2026-12-08): paid Run is off unless the server opts in. With `paidRun: false` in the
 * options table, the canvas confirm, library Remix and the chat card still show the estimate and the picker, Run is
 * off, one line says why, and no POST /api/generate leaves the page. A 403 `paid_run_off` that arrives anyway (a stale
 * table) is an ordinary error, not the held state, and is not retried. The options refetch gives up after 10 s.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part } from "@/agent-ui/ChatPanel";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { refreshGenOptions, resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetAgentStores } from "@/agent-ui/store";
import { estimateOf, jobOf, json, MOCK_OPTIONS, mockFetch } from "./helpers";
import { openMake, renderLayer } from "./layer";

const OFF = "Paid runs are off in this build. Estimates still work.";
const OFF_TABLE = { ...MOCK_OPTIONS, provider: "higgsfield" as const, paidRun: false };
const priced = () => estimateOf({ model: "mock-image-1", resolution: "1k", quality: null, aspect: "1:1", sourceCount: 0, credits: 2, livePrice: true });
const REQ = { mode: "generate" as const, prompt: "a blue lamp", sources: [], canvas: { canvasId: "main" }, model: "mock-image-1", resolution: "1k" };

beforeEach(() => {
  __resetAgentStores();
  resetGenOptionsCache();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const gated = () =>
  mockFetch({
    "GET /api/generate/options": () => json({ options: OFF_TABLE }),
    "POST /api/generate/estimate": () => json({ estimate: priced() }),
    "POST /api/generate": () => json({ job: jobOf() }, 202),
  });

describe("f: paidRun false holds Run back on every owner surface", () => {
  it("canvas cost confirm", async () => {
    const f = gated();
    renderLayer();
    openMake();
    await screen.findByTestId("gen-model");
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const card = await screen.findByTestId("estimate-confirm");
    expect(within(card).getByTestId("gen-model")).toBeTruthy();
    const run = within(card).getByTestId("estimate-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(within(card).getByTestId("paid-run-off").textContent).toBe(OFF);
    fireEvent.click(run);
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
  });

  it("library Remix", async () => {
    const f = gated();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /remix/i }));
    fireEvent.change(await screen.findByTestId("remix-prompt-input"), { target: { value: "make it blue" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    const card = await screen.findByTestId("estimate-confirm");
    await within(card).findByTestId("gen-model");
    const run = within(card).getByTestId("estimate-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(within(card).getByTestId("paid-run-off").textContent).toBe(OFF);
    fireEvent.click(run);
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
  });

  it("chat estimate card", async () => {
    const f = gated();
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced(), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    await within(card).findByTestId("gen-model");
    const run = within(card).getByTestId("agent-estimate-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    expect(within(card).getByTestId("paid-run-off").textContent).toBe(OFF);
    fireEvent.click(run);
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
  });
});

describe("g: a 403 paid_run_off that arrives anyway", () => {
  it("is an ordinary error with the message, not held, and is sent once", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: priced() }),
      "POST /api/generate": () => json({ error: OFF, code: "paid_run_off" }, 403),
    });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced(), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    fireEvent.click(within(card).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-status").textContent).toBe(OFF));
    expect(within(card).queryByTestId("generation-held-clear")).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });
});

describe("item 4: the options refetch is bounded", () => {
  it("gives up after 10 s and returns null, as a failed load does", async () => {
    vi.useFakeTimers();
    mockFetch({
      "GET /api/generate/options": (c) =>
        new Promise<Response>((_, reject) => c.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
    });
    let out: unknown = "pending";
    void refreshGenOptions().then((o) => (out = o));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(out).toBe("pending");
    await vi.advanceTimersByTimeAsync(2);
    expect(out).toBeNull();
  });
});
