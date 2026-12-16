/**
 * Fix batch after the Sol review of G1 (docs/plans/2026-12-08-generation-options-review.md): the reported charge on
 * every owner path (BLOCK 1), the start lock and the held state after an unclear start (BLOCK 2), the approved tuple
 * the Run sends (WARN 1), Check price on a history card over the cap (WARN 2), the options table refetched after a
 * provider change (WARN 4) and the default model marked in the menu (NIT 1). No library item is read.
 */
import { publicOptions, HIGGSFIELD_TABLE } from "@/agent-server/providers/options";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part } from "@/agent-ui/ChatPanel";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { cachedGenOptions, resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetKeys } from "@/agent-ui/key-state";
import { __resetAgentStores } from "@/agent-ui/store";
import { useGeneration } from "@/agent-ui/useGeneration";
import type { GenEstimate, GenJob } from "@stash/schema";
import { estimateOf, jobOf, json, MOCK_OPTIONS, mockFetch } from "./helpers";
import { openMake, renderLayer } from "./layer";

type Body = { model?: string; resolution?: string; quality?: string };
const priced = (b: Body, over: Partial<GenEstimate> = {}) =>
  estimateOf({ model: b.model ?? "mock-image-1", resolution: b.resolution ?? "1k", quality: b.quality ?? null, aspect: "1:1", sourceCount: 0, credits: 2, livePrice: true, ...over });

beforeEach(() => {
  __resetAgentStores();
  sessionStorage.clear();
  __resetKeys();
  resetGenOptionsCache();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openConfirm() {
  renderLayer();
  openMake();
  await screen.findByTestId("gen-model");
  fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
  fireEvent.click(screen.getByTestId("prompt-generate"));
  return screen.findByTestId("estimate-confirm");
}

function renderRemix() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" />
    </QueryClientProvider>,
  );
}
async function openRemixConfirm() {
  renderRemix();
  fireEvent.click(screen.getByRole("button", { name: /remix/i }));
  fireEvent.change(await screen.findByTestId("remix-prompt-input"), { target: { value: "make it blue" } });
  fireEvent.click(screen.getByTestId("remix-continue"));
  return screen.findByTestId("estimate-confirm");
}

const REQ = { mode: "generate" as const, prompt: "a blue lamp", sources: [], canvas: { canvasId: "main" }, model: "mock-image-1", resolution: "1k" };
const charged = (status: GenJob["status"]) => jobOf({ status, credits: 2, chargedCredits: 9, ...(status === "failure" ? { errorCode: "bad_result" as const } : {}) });

/** A POST /api/generate that answers only when released. */
function heldStart(answer: () => Response | Promise<Response> = () => json({ job: jobOf({ status: "in_progress" }) }, 202)) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return { route: async () => (await gate, answer()), release: () => act(async () => release()) };
}

describe("BLOCK 1: a charge above the quote shows on every owner path", () => {
  for (const status of ["success", "failure"] as const) {
    it(`canvas image form (${status})`, async () => {
      mockFetch({
        "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
        "POST /api/generate": () => json({ job: jobOf({ status: "in_progress" }) }, 202),
        "GET /api/generate/*": () => json({ job: charged(status) }),
      });
      await openConfirm();
      fireEvent.click(screen.getByTestId("estimate-run"));
      const note = await screen.findByTestId("generation-charged", {}, { timeout: 4000 });
      expect(note.textContent).toBe("Charged 9 credits (estimate 2)");
    });

    it(`library Remix (${status})`, async () => {
      mockFetch({
        "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
        "POST /api/generate": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }, 202),
        "GET /api/generate/*": () => json({ job: { ...charged(status), mode: "remix" } }),
      });
      await openRemixConfirm();
      fireEvent.click(screen.getByTestId("estimate-run"));
      const note = await screen.findByTestId("generation-charged", {}, { timeout: 4000 });
      expect(note.textContent).toBe("Charged 9 credits (estimate 2)");
    });

    it(`chat estimate card (${status})`, async () => {
      mockFetch({
        "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
        "POST /api/generate": () => json({ job: jobOf({ status: "in_progress" }) }, 202),
        "GET /api/generate/*": () => json({ job: charged(status) }),
      });
      render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({ resolution: "1k" }), request: REQ }} live />);
      fireEvent.click(within(screen.getByTestId("agent-estimate-card")).getByTestId("agent-estimate-run"));
      const note = await screen.findByTestId("generation-charged", {}, { timeout: 4000 });
      expect(note.textContent).toBe("Charged 9 credits (estimate 2)");
    });
  }
});

describe("BLOCK 2: the start lock and the held state", () => {
  it("canvas: Cancel, Escape and Dismiss do not abandon a pending start; the controls stay frozen", async () => {
    const held = heldStart();
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": held.route,
      "GET /api/generate/*": () => json({ job: jobOf({ status: "in_progress" }) }),
    });
    const confirm = await openConfirm();
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    const cancel = within(confirm).getByTestId("estimate-cancel") as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    expect((within(confirm).getByTestId("gen-model") as HTMLSelectElement).disabled).toBe(true);
    fireEvent.click(cancel);
    fireEvent.keyDown(document, { key: "Escape" });
    // No Dismiss while the start is pending.
    expect(screen.queryByTestId("generation-dismiss")).toBeNull();
    expect(screen.getByTestId("estimate-confirm")).toBeTruthy();
    await held.release();
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("library Remix: Cancel, Escape, an outside press and Dismiss do not abandon a pending start", async () => {
    const held = heldStart(() => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }, 202));
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": held.route,
      "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }),
    });
    const confirm = await openRemixConfirm();
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect((within(confirm).getByTestId("estimate-cancel") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("generation-dismiss")).toBeNull();
    await held.release();
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
  });

  it("a reset or a second start while the first POST is pending sends nothing more (the lock belongs to the first)", async () => {
    const held = heldStart();
    const f = mockFetch({ "POST /api/generate": held.route, "GET /api/generate/*": () => json({ job: jobOf({ status: "in_progress" }) }) });
    const { result } = renderHook(() => useGeneration({ pollMs: 50 }));
    const est = priced({});
    act(() => void result.current.start({ mode: "generate", prompt: "a", sources: [] }, est));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    act(() => result.current.reset());
    act(() => void result.current.start({ mode: "generate", prompt: "b", sources: [] }, est));
    act(() => void result.current.ask({ mode: "generate", prompt: "c", sources: [] }));
    expect(result.current.flow.phase).toBe("starting");
    await held.release();
    await waitFor(() => expect(result.current.flow.phase).toBe("running"));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
  });

  const unclear: [string, () => Response | Promise<Response>][] = [
    ["the POST fails (no answer)", () => Promise.reject(new TypeError("network down"))],
    ["the answer cannot be read", () => new Response("<html>", { status: 202 })],
    ["a gateway error with no code", () => new Response("bad gateway", { status: 502 })],
  ];
  it.each(unclear)("when %s: no retry, no Run; a held note says to check the canvas until the owner clears it", async (_name, answer) => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": answer,
    });
    await openConfirm();
    fireEvent.click(screen.getByTestId("estimate-run"));
    const status = await screen.findByTestId("generation-status");
    await waitFor(() => expect(status.getAttribute("data-phase")).toBe("held"));
    expect(status.textContent).toMatch(/may have started/i);
    expect(status.textContent).toMatch(/check the canvas/i);
    expect(screen.queryByTestId("estimate-run")).toBeNull();
    expect(screen.queryByTestId("generation-dismiss")).toBeNull();
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("generation-held-clear"));
    await waitFor(() => expect(screen.queryByTestId("generation-status")).toBeNull());
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("a definite refusal (402 cap) is an ordinary error, not held", async () => {
    mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ error: "daily cap reached", code: "cap_exceeded" }, 402),
    });
    await openConfirm();
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("error"));
  });

  it("the chat card: an unclear start holds the card with no Run until the owner clears it", async () => {
    const f = mockFetch({ "POST /api/generate": () => Promise.reject(new TypeError("network down")) });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({ resolution: "1k" }), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    fireEvent.click(within(card).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-status").textContent).toMatch(/may have started/i));
    expect(within(card).queryByTestId("agent-estimate-run")).toBeNull();
    fireEvent.click(within(card).getByTestId("generation-held-clear"));
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-run").textContent).toBe("Check price"));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });
});

describe("WARN 1: Run sends the approved tuple", () => {
  it("the canvas Run carries provider, model, level, quality, aspect, source count and price of the estimate", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { aspect: "16:9", credits: 3 }) }),
      "POST /api/generate": () => json({ job: jobOf() }, 202),
    });
    await openConfirm();
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({
      maxCredits: 3,
      approved: { provider: "mock", model: "mock-image-1", resolution: "1k", quality: null, aspect: "16:9", sourceCount: 0, credits: 3 },
    });
  });
});

describe("WARN 1: an estimate from before G1 (no aspect)", () => {
  it("is priced again on Run instead of posted without the tuple; the new price runs with it", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf() }, 202),
    });
    render(<Part part={{ kind: "estimate", callId: "old", estimate: { ...priced({}), aspect: undefined }, request: REQ }} live />);
    const run = () => within(screen.getByTestId("agent-estimate-card")).getByTestId("agent-estimate-run") as HTMLButtonElement;
    fireEvent.click(run());
    await waitFor(() => expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    await waitFor(() => expect(run().disabled).toBe(false));
    fireEvent.click(run());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ approved: { aspect: "1:1", credits: 2 } });
  });
});

describe("WARN 2: a history card over the cap", () => {
  // W1-B1 narrowing: a stored card runs only its own unused key; the cap holds its Run back and nothing is priced again.
  it("whose key is unused offers Run, held back by the cap, and posts nothing", async () => {
    const KEY = "a_" + "f".repeat(32);
    const f = mockFetch({ [`GET /api/generate/${KEY}`]: () => json({ key: { status: "unused" } }) });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({}, { allowed: false, reason: "daily cap", approvalKey: KEY }), request: REQ }} live={false} />);
    const run = () => within(screen.getByTestId("agent-estimate-card")).getByTestId("agent-estimate-run") as HTMLButtonElement;
    await waitFor(() => expect(run().textContent).toMatch(/^Run/));
    expect(run().disabled).toBe(true);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
  });
});

describe("WARN 4: the options table is fetched again after a provider change", () => {
  it("a 409 for a changed provider refetches the table, re-resolves the choice and asks again (never runs)", async () => {
    const HF = publicOptions(HIGGSFIELD_TABLE, true);
    let tables = 0;
    const f = mockFetch({
      "GET /api/generate/options": () => json({ options: tables++ ? HF : MOCK_OPTIONS }),
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ error: "the image provider changed to higgsfield; check the price again", code: "estimate_changed" }, 409),
    });
    await openConfirm();
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("GET", "/api/generate/options")).toHaveLength(2));
    await waitFor(() => expect(f.find("POST", "/api/generate/estimate")).toHaveLength(2));
    expect(f.find("POST", "/api/generate/estimate")[1]!.body).toMatchObject({ model: "nano_banana_2", resolution: "2k" });
    expect(cachedGenOptions()?.provider).toBe("higgsfield");
    await waitFor(() => expect([...(screen.getAllByTestId("gen-model")[0] as HTMLSelectElement).options].map((o) => o.value)).toContain("nano_banana_2"));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });
});

describe("audit 2: a re-price after estimate_changed keeps a defaulted level unnamed", () => {
  it("a frame request with no level is re-priced with no level, so the server can raise it again", async () => {
    const f = mockFetch({
      "GET /api/generate/options": () => json({ options: MOCK_OPTIONS }),
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { resolution: "2k" }) }),
    });
    const { result } = renderHook(() => useGeneration());
    // A frame quote whose level the server chose (the card's frameRequest carries no level).
    const frameRequest = { mode: "generate" as const, prompt: "a poster", sources: [], model: "mock-image-1", canvas: { canvasId: "main", frameId: "f1" } };
    await act(() => result.current.reprice(frameRequest, undefined));
    const body = f.find("POST", "/api/generate/estimate")[0]!.body as Body;
    expect(body.model).toBe("mock-image-1");
    expect(body).not.toHaveProperty("resolution");
    expect(body).not.toHaveProperty("quality");
  });
  it("a named level is still kept", async () => {
    const f = mockFetch({
      "GET /api/generate/options": () => json({ options: MOCK_OPTIONS }),
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
    });
    const { result } = renderHook(() => useGeneration());
    await act(() => result.current.reprice({ ...REQ, resolution: "2k" }, undefined));
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ model: "mock-image-1", resolution: "2k" });
  });
});

describe("NIT 1: the model menu marks the default", () => {
  it("labels the mode's default model", async () => {
    mockFetch({});
    renderLayer();
    openMake();
    const menu = (await screen.findByTestId("gen-model")) as HTMLSelectElement;
    const labels = [...menu.options].map((o) => o.textContent);
    expect(labels).toContain("Mock image (default)");
    expect(labels.filter((l) => l?.includes("(default)"))).toHaveLength(1);
  });
});
