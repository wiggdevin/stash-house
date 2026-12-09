/**
 * G1 UI: the owner picks the image model and level in the image form, the cost confirm, the chat estimate card and
 * library Remix; the price on screen is always a live quote for exactly that choice, and Run is bound to it.
 * Also the lead's two dock items: an image draft keeps the dock open on an outside press, a deliberate close drops an
 * unapproved estimate, and Cancel on the confirm returns focus to the image field. No library item is read.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GenerationCard, Part } from "@/agent-ui/ChatPanel";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetAgentStores } from "@/agent-ui/store";
import type { GenEstimate } from "@stash/schema";
import { estimateOf, jobOf, json, mockFetch } from "./helpers";
import { openMake, renderLayer } from "./layer";

const LEVEL: Record<string, number> = { "1k": 1, "2k": 2, "4k": 3 };
type Body = { model?: string; resolution?: string; quality?: string };
/** The mock's price: base 1 x level index x quality index (as mockCredits on the server). */
const priced = (b: Body, over: Partial<GenEstimate> = {}) =>
  estimateOf({
    model: b.model ?? "mock-image-1",
    resolution: b.resolution ?? "1k",
    quality: b.quality ?? null,
    credits: (LEVEL[b.resolution ?? "1k"] ?? 1) * (b.quality === "high" ? 2 : 1),
    livePrice: true,
    ...over,
  });

beforeEach(() => {
  __resetAgentStores();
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
  await screen.findByTestId("gen-model"); // the table loaded with the form
  fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
  fireEvent.click(screen.getByTestId("prompt-generate"));
  return screen.findByTestId("estimate-confirm");
}

const level = (root: HTMLElement, i: number) => fireEvent.change(within(root).getByTestId("gen-level"), { target: { value: String(i) } });
const runButton = () => screen.getByTestId("estimate-run") as HTMLButtonElement;

describe("image form and cost confirm", () => {
  it("the form shows the model menu and level slider; a level change re-estimates, Run is off while stale, and Run sends the shown choice", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf() }, 202),
    });
    const confirm = await openConfirm();
    expect(screen.getByTestId("estimate-credits").textContent).toBe("1 credit");
    expect(screen.getByTestId("estimate-choice").textContent).toBe("mock · Mock image · 1K");
    level(confirm, 2);
    // Stale at once: the old number greys out and Run is off until the new price lands.
    expect(runButton().disabled).toBe(true);
    expect(screen.getByTestId("estimate-stale")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("3 credits"));
    expect(runButton().disabled).toBe(false);
    expect(f.find("POST", "/api/generate/estimate").map((c) => (c.body as Body).resolution)).toEqual(["1k", "4k"]);
    fireEvent.click(runButton());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ model: "mock-image-1", resolution: "4k", provider: "mock", maxCredits: 3 });
    // The pick is remembered for the next form.
    expect(JSON.parse(localStorage.getItem("stash.gen.choice")!)).toEqual({ model: "mock-image-1", resolution: "4k", quality: null });
  });

  it("drops a late answer: only the newest choice's price is shown", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    mockFetch({
      "POST /api/generate/estimate": async (c) => {
        const b = c.body as Body;
        if (b.resolution === "2k") await held; // the older request answers last
        return json({ estimate: priced(b) });
      },
    });
    const confirm = await openConfirm();
    level(confirm, 1);
    await new Promise((r) => setTimeout(r, 350)); // the 2k request is in flight
    level(confirm, 2);
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("3 credits"));
    await act(async () => release());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("estimate-credits").textContent).toBe("3 credits");
    expect(within(confirm).getByTestId("gen-level-value").textContent).toBe("4K");
  });

  it("a level change in the form while the confirm is open re-prices the confirm; a prompt edit drops it", async () => {
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    await openConfirm();
    level(screen.getByTestId("prompt-bar"), 1);
    expect(runButton().disabled).toBe(true);
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("2 credits"));
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a green chair" } });
    await waitFor(() => expect(screen.queryByTestId("estimate-confirm")).toBeNull());
  });

  it("a failed re-price leaves no Run and says why", async () => {
    let n = 0;
    mockFetch({ "POST /api/generate/estimate": (c) => (n++ ? json({ error: "the provider did not answer", code: "provider_failed" }, 502) : json({ estimate: priced(c.body as Body) })) });
    const confirm = await openConfirm();
    level(confirm, 1);
    await waitFor(() => expect(screen.getByTestId("estimate-stale").getAttribute("class")).toContain("text-destructive"));
    expect(runButton().disabled).toBe(true);
  });

  it("a model with one level has no level slider; a model with a quality shows both", async () => {
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    renderLayer();
    openMake();
    const menu = (await screen.findByTestId("gen-model")) as HTMLSelectElement;
    fireEvent.change(menu, { target: { value: "mock-image-lite" } });
    expect(screen.queryByTestId("gen-level")).toBeNull();
    expect(screen.queryByTestId("gen-quality")).toBeNull();
    fireEvent.change(menu, { target: { value: "mock-image-hq" } });
    expect(screen.getByTestId("gen-level")).toBeTruthy();
    expect(screen.getByTestId("gen-quality")).toBeTruthy();
  });

  it("ignores a remembered choice the provider no longer offers", async () => {
    localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "gone-model", resolution: "8k", quality: "ultra" }));
    const f = mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    await openConfirm();
    expect((screen.getAllByTestId("gen-model")[0] as HTMLSelectElement).value).toBe("mock-image-1");
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ model: "mock-image-1", resolution: "1k" });
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).not.toHaveProperty("quality");
  });

  it("a remembered level that is no longer offered falls back to the model's default", async () => {
    localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "mock-image-hq", resolution: "4k", quality: "high" }));
    const f = mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    await openConfirm();
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ model: "mock-image-hq", resolution: "1k", quality: "high" });
  });

  it("a double click on Run after a re-price sends one generation", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf() }, 202),
    });
    const confirm = await openConfirm();
    level(confirm, 1);
    await waitFor(() => expect(runButton().disabled).toBe(false));
    fireEvent.click(runButton());
    fireEvent.click(runButton());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("Kie: the confirm says the price is fixed", async () => {
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { provider: "kie", livePrice: false }) }) });
    await openConfirm();
    expect(screen.getByTestId("estimate-fixed").textContent).toContain("Fixed price");
  });
});

describe("dock: the image form and its estimate (lead note 2026-12-08)", () => {
  it("an outside press keeps the dock open while the image form holds text", async () => {
    mockFetch({});
    renderLayer();
    openMake();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.pointerDown(document.body);
    await new Promise((r) => setTimeout(r, 50));
    // Still open (an empty dock would close to its capsule, S1 -> S0).
    expect(screen.queryByTestId("agent-dock-toggle")).toBeNull();
    expect(screen.getByTestId("agent-dock")).toBeTruthy();
    expect(screen.getByTestId("prompt-bar")).toBeTruthy();
    expect((screen.getByTestId("prompt-input") as HTMLTextAreaElement).value).toBe("a red chair");
  });

  it("closing the form during a slow estimate drops it: after reopening there is no stale Run", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    mockFetch({
      "POST /api/generate/estimate": async (c) => {
        await held;
        return json({ estimate: priced(c.body as Body) });
      },
    });
    renderLayer();
    openMake();
    await screen.findByTestId("gen-model");
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    fireEvent.click(screen.getByTestId("agent-image-toggle")); // deliberate close
    await act(async () => release());
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    fireEvent.click(screen.getByTestId("agent-image-toggle")); // reopen
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    expect(screen.queryByTestId("estimate-run")).toBeNull();
  });

  it("closing the form keeps a submitted run going", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf({ status: "in_progress" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "in_progress" }) }),
    });
    await openConfirm();
    fireEvent.click(runButton());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await waitFor(() => expect(screen.getByTestId("generation-status")).toBeTruthy());
  });

  it("Cancel returns focus to the image field when the Generate button had focus", async () => {
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    renderLayer();
    openMake();
    await screen.findByTestId("gen-model");
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    const generate = screen.getByTestId("prompt-generate");
    generate.focus(); // Chrome and Firefox focus a clicked button: the trap would return focus here
    fireEvent.click(generate);
    const cancel = await screen.findByTestId("estimate-cancel");
    fireEvent.click(cancel);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("prompt-input")));
    await new Promise((r) => setTimeout(r, 30));
    expect(document.activeElement).toBe(screen.getByTestId("prompt-input"));
  });

  it("Cancel returns focus to the image field when nothing had focus (Safari)", async () => {
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    renderLayer();
    openMake();
    await screen.findByTestId("gen-model");
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.click(screen.getByTestId("prompt-generate"));
    fireEvent.click(await screen.findByTestId("estimate-cancel"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("prompt-input")));
  });
});

describe("chat estimate card", () => {
  const REQ = { mode: "generate" as const, prompt: "a blue lamp", sources: [], canvas: { canvasId: "main" }, model: "mock-image-1", resolution: "1k" };

  it("a level change on the card re-prices it, and Run sends the new choice", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf() }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success" }) }),
    });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({ resolution: "1k" }), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    await within(card).findByTestId("gen-level");
    level(card, 1);
    expect((within(card).getByTestId("agent-estimate-run") as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-run").textContent).toBe("Run · 2 credits"));
    fireEvent.click(within(card).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ resolution: "2k", provider: "mock", maxCredits: 2 });
  });

  it("a card from history prices again on the first click and runs on the second", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { credits: 2 }) }),
      "POST /api/generate": () => json({ job: jobOf() }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success" }) }),
    });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({ resolution: "1k" }), request: REQ }} live={false} />);
    const run = () => within(screen.getByTestId("agent-estimate-card")).getByTestId("agent-estimate-run");
    expect(run().textContent).toBe("Check price");
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0); // no re-price on mount
    fireEvent.click(run());
    await waitFor(() => expect(run().textContent).toBe("Run · 2 credits"));
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    fireEvent.click(run());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ maxCredits: 2 });
  });

  it("an old card (estimate and request from before levels) still shows and prices again before it runs", async () => {
    const f = mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    const old = estimateOf({ model: "mock-image", credits: 1 }); // no resolution, quality or livePrice
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: old, request: { mode: "generate", prompt: "p", sources: [] } }} live={false} />);
    const card = screen.getByTestId("agent-estimate-card");
    expect(within(card).getByTestId("agent-estimate-choice").textContent).toBe("mock · mock-image");
    fireEvent.click(within(card).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toEqual({ mode: "generate", prompt: "p", sources: [] });
  });

  it("after a failed Run the card prices again instead of running on the old estimate", async () => {
    let starts = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => (starts++ ? json({ job: jobOf() }, 202) : json({ error: "nope", code: "provider_failed" }, 502)),
    });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({ resolution: "1k" }), request: REQ }} live />);
    const run = () => within(screen.getByTestId("agent-estimate-card")).getByTestId("agent-estimate-run");
    fireEvent.click(run());
    await waitFor(() => expect(run().textContent).toBe("Check price"));
    fireEvent.click(run());
    await waitFor(() => expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("the generation card shows a charge above the approved estimate", () => {
    render(<GenerationCard job={jobOf({ status: "success", credits: 2, chargedCredits: 9 })} />);
    expect(screen.getByTestId("agent-generation-charged").textContent).toBe("Charged 9 credits (estimate 2)");
  });
});

describe("library Remix", () => {
  it("the confirm carries the controls; a level change re-prices and Run sends the choice", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ job: jobOf({ mode: "remix" }) }, 202),
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: /remix/i }));
    fireEvent.change(await screen.findByTestId("remix-prompt-input"), { target: { value: "make it blue" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    const confirm = await screen.findByTestId("estimate-confirm");
    await within(confirm).findByTestId("gen-level");
    level(confirm, 1);
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("2 credits"));
    fireEvent.click(runButton());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ mode: "remix", resolution: "2k", provider: "mock", maxCredits: 2 });
  });
});
