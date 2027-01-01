import type { GenEstimate, GenJob } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIGGSFIELD_TABLE, publicOptions } from "@/agent-server/providers/options";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { GenerationCard, Part } from "@/agent-ui/ChatPanel";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { cachedGenOptions, refreshGenOptions, resetGenOptionsCache, storeChoice, storedChoice } from "@/agent-ui/genOptions";
import { __resetKeys, keyTiming } from "@/agent-ui/key-state";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { __resetAgentStores } from "@/agent-ui/store";
import { useGeneration } from "@/agent-ui/useGeneration";
import { deferred, estimateOf, JOB_ID, jobOf, json, MOCK_OPTIONS, mockFetch } from "./helpers";
import { node, openMake, renderLayer } from "./layer";

type Body = { model?: string; resolution?: string; quality?: string };
const LEVEL: Record<string, number> = { "1k": 1, "2k": 2, "4k": 3 };
const priced = (b: Body = {}, over: Partial<GenEstimate> = {}) =>
  estimateOf({ model: b.model ?? "mock-image-1", resolution: b.resolution ?? "1k", quality: b.quality ?? null, aspect: "1:1", sourceCount: 0, credits: (LEVEL[b.resolution ?? "1k"] ?? 1) * (b.quality === "high" ? 2 : 1), livePrice: true, ...over });
const REQ = { mode: "generate" as const, prompt: "a blue lamp", sources: [], canvas: { canvasId: "main" }, model: "mock-image-1", resolution: "1k" };
const MEDIA = [{ itemId: "img_1", part: null, title: "Blue hour", rightsUse: "educational" as const, commercialUse: false }, { itemId: "u_mine", part: null, title: "My sketch", rightsUse: "owned" as const, commercialUse: true }];
const OFF = "Paid runs are off in this build. Estimates still work.";

const level = (root: HTMLElement, i: number) => fireEvent.change(within(root).getByTestId("gen-level"), { target: { value: String(i) } });
const runBtn = () => screen.getByTestId("estimate-run") as HTMLButtonElement;
async function openConfirm() {
  renderLayer(); openMake(); await screen.findByTestId("gen-model");
  fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
  fireEvent.click(screen.getByTestId("prompt-generate"));
  return screen.findByTestId("estimate-confirm");
}
async function openRemixConfirm() {
  render(<QueryClientProvider client={new QueryClient()}><RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: /remix/i }));
  fireEvent.change(await screen.findByTestId("remix-prompt-input"), { target: { value: "make it blue" } });
  fireEvent.click(screen.getByTestId("remix-continue"));
  return screen.findByTestId("estimate-confirm");
}
async function openSurface(surface: "canvas" | "remix" | "card", est = priced({ resolution: "1k" })) {
  if (surface === "canvas") return { box: await openConfirm(), runId: "estimate-run" };
  if (surface === "remix") return { box: await openRemixConfirm(), runId: "estimate-run" };
  render(<Part part={{ kind: "estimate", callId: "c1", estimate: est, request: REQ }} live />);
  return { box: screen.getByTestId("agent-estimate-card"), runId: "agent-estimate-run" };
}
function heldStart(answer: () => Response | Promise<Response> = () => json({ job: jobOf({ status: "in_progress" }) }, 202)) {
  const g = deferred<void>();
  return { route: async () => (await g.promise, answer()), release: () => act(async () => g.resolve()) };
}

beforeEach(() => { __resetAgentStores(); __resetKeys(); sessionStorage.clear(); resetGenOptionsCache(); localStorage.clear(); keyTiming.pollMs = 20; keyTiming.backoffMs = 5; });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); storeChoice({ model: "reset", resolution: null, quality: null }); localStorage.clear(); });

describe("estimate confirm & canvas prompt bar", () => {
  it("explains subscription usage and keeps the reference disclosure for Codex remixes", () => {
    const onRun = vi.fn();
    render(<EstimateConfirm estimate={estimateOf({ provider: "codex", credits: 0, livePrice: false, sendsMedia: MEDIA })} title="Remix" onRun={onRun} onCancel={() => {}} />);
    const box = screen.getByTestId("estimate-confirm");
    expect(box.textContent).toContain("ChatGPT subscription");
    expect(box.textContent).not.toMatch(/credits|fixed price|spent today/i);
    expect(screen.getByTestId("estimate-sends-media").textContent).toContain("Sends 2 images to OpenAI");
    fireEvent.click(within(box).getByRole("button", { name: "Run" }));
    expect(onRun).toHaveBeenCalledOnce();
  });

  it("lists sendsMedia with rights chips, disables disallowed Run, and cancels on Escape", () => {
    const onRun = vi.fn(), onCancel = vi.fn();
    render(<EstimateConfirm estimate={estimateOf({ sendsMedia: MEDIA })} title="Remix 2 images" onRun={onRun} onCancel={onCancel} />);
    const box = screen.getByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-credits").textContent).toBe("2 credits");
    expect(within(box).getByTestId("estimate-sends-media").textContent).toContain("These 2 images leave this machine (sent to mock)");
    expect(within(box).getAllByTestId("estimate-media").map((r) => within(r).getByTestId("rights-chip").dataset.rights)).toEqual(["educational", "owned"]);
    fireEvent.click(runBtn()); expect(onRun).toHaveBeenCalledOnce();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }); expect(onCancel).toHaveBeenCalledOnce();

    cleanup();
    const blockedRun = vi.fn();
    render(<EstimateConfirm estimate={estimateOf({ allowed: false, spentToday: 19, reason: "Cap passed." })} title="Gen" onRun={blockedRun} onCancel={() => {}} />);
    expect(runBtn().disabled).toBe(true);
    expect(screen.getByTestId("estimate-reason").textContent).toBe("Cap passed.");
    fireEvent.click(runBtn()); expect(blockedRun).not.toHaveBeenCalled();
  });

  it("estimates, sends approved tuple + maxCredits + canvas target, follows job, clears prompt, handles 409/422, and stops pointer propagation", async () => {
    let polls = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { credits: 7, aspect: "16:9" }) }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 7, canvasId: "main", nodeId: "n_ph" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: polls++ ? "success" : "in_progress" }) }),
    });
    const onDown = vi.fn();
    const { container } = renderLayer({ viewport: { x: 640, y: 400, zoom: 2 } });
    container.parentElement!.addEventListener("pointerdown", onDown);
    openMake();
    fireEvent.pointerDown(screen.getByTestId("prompt-input"));
    expect(onDown).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
    fireEvent.click(runBtn());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ maxCredits: 7, canvas: { canvasId: "main", x: Math.round((1024 / 2 - 640) / 2), y: Math.round((768 / 2 - 400) / 2) }, approved: { provider: "mock", model: "mock-image-1", aspect: "16:9", credits: 7 } });
    await waitFor(() => expect(screen.getByTestId("generation-status").textContent).toContain("Placeholder only"), { timeout: 4000 });
    await waitFor(() => expect((screen.getByTestId("prompt-input") as HTMLInputElement).value).toBe(""));

    // 422 remote-media refusal clears on prompt edit
    cleanup(); __resetAgentStores();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/generate/estimate": () => json({ error: "source img is remote media", code: "source_not_image" }, 422) });
    renderLayer({ nodes: [node("img")], selectedNodeIds: ["img"] }); openMake();
    const prompt = screen.getByTestId("prompt-input");
    fireEvent.change(prompt, { target: { value: "first" } }); fireEvent.click(screen.getByTestId("remix-button"));
    expect((await screen.findByTestId("generation-status")).textContent).toContain("remote media");
    fireEvent.change(prompt, { target: { value: "next" } });
    expect(screen.queryByTestId("generation-status")).toBeNull();
  });

  it("keeps targets above bottom rail, gates Remix by remixable nodes, and gives every canvas control a testid and accessible name", async () => {
    for (const button of ["prompt-generate", "remix-button"] as const) {
      cleanup();
      const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
      renderLayer({ railHeight: 56, viewport: { x: 0, y: 0, zoom: 1 }, nodes: [node("img", { left: 100, top: 750 })], selectedNodeIds: ["img"] });
      openMake(); fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "at dusk" } }); fireEvent.click(screen.getByTestId(button));
      await screen.findByTestId("estimate-confirm");
      expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ canvas: { y: button === "prompt-generate" ? (768 - 56) / 2 : 768 - 56 - 24 } });
    }
    const nodes = [node("img"), node("vid", { itemKind: "video" }), node("vid-bare", { itemKind: "video", cache: { title: "No poster", cover: null, width: 400, height: 300 } }), node("font", { itemKind: "font-family" }), node("ph", { genStatus: "in_progress" }), node("part", { itemKind: "image", itemId: "kit-1", part: "assets[2]" })];
    mockFetch({});
    for (const [ids, shown] of [[[], false], [["img"], true], [["vid"], true], [["vid-bare"], false], [["font"], false], [["ph"], false], [["font", "img"], true]] as [string[], boolean][]) {
      cleanup(); renderLayer({ nodes, selectedNodeIds: ids }); openMake();
      expect(!!screen.queryByTestId("remix-button"), ids.join(",")).toBe(shown);
    }
    cleanup();
    const f = mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: MEDIA }) }) });
    renderLayer({ nodes, selectedNodeIds: ["img", "font", "part", "vid"] }); openMake();
    fireEvent.click(screen.getByTestId("agent-expand"));
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(screen.getByTestId("remix-button")); await screen.findByTestId("estimate-confirm");
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ mode: "remix", sources: [{ itemId: "item-img", part: null }, { itemId: "kit-1", part: "assets[2]" }, { itemId: "item-vid", part: null }], canvas: { x: 300 } });
    const controls = [...document.body.querySelectorAll("button,a[href],input,textarea,select,[role=switch]")];
    expect(controls.filter((el) => !el.getAttribute("data-testid"))).toEqual([]);
    const named = (el: Element) => (el.getAttribute("aria-label") || el.getAttribute("title") || (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.textContent || "").trim();
    expect(controls.filter((el) => !named(el))).toEqual([]);
  });
});

describe("generation options UI, live re-pricing, dock interactions, and choice storage", () => {
  it("re-prices on level change in confirm/form/card/Remix, drops late answers, handles double-click Run, fixed price, and failed re-price", async () => {
    const gate = deferred<void>();
    const f = mockFetch({
      "POST /api/generate/estimate": async (c) => { const b = c.body as Body; if (b.resolution === "2k") await gate.promise; return json({ estimate: priced(b) }); },
      "POST /api/generate": () => json({ job: jobOf() }, 202),
    });
    const confirm = await openConfirm();
    expect([...(screen.getAllByTestId("gen-model")[0] as HTMLSelectElement).options].map((o) => o.textContent)).toContain("Mock image (default)");
    level(confirm, 1); expect(runBtn().disabled).toBe(true); expect(screen.getByTestId("estimate-stale")).toBeTruthy();
    await new Promise((r) => setTimeout(r, 340));
    level(confirm, 2);
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("3 credits"));
    await act(async () => gate.resolve());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("estimate-credits").textContent).toBe("3 credits");
    fireEvent.click(runBtn()); fireEvent.click(runBtn());
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ model: "mock-image-1", resolution: "4k", maxCredits: 3 });

    // Form level change re-prices open confirm; prompt edit drops confirm; Kie fixed price; failed re-price shows destructive
    cleanup(); __resetAgentStores(); resetGenOptionsCache(); localStorage.clear();
    let n = 0;
    mockFetch({ "POST /api/generate/estimate": (c) => (n++ === 2 ? json({ error: "down" }, 502) : json({ estimate: priced(c.body as Body, { provider: "kie", livePrice: false }) })) });
    await openConfirm();
    expect(screen.getByTestId("estimate-fixed").textContent).toContain("Fixed price");
    fireEvent.click(screen.getByTestId("make-settings-chip"));
    level(screen.getByTestId("prompt-bar"), 1);
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("2 credits"));
    level(screen.getByTestId("prompt-bar"), 2);
    await waitFor(() => expect(screen.getByTestId("estimate-stale").className).toContain("text-destructive"));
    expect(runBtn().disabled).toBe(true);
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a green chair" } });
    await waitFor(() => expect(screen.queryByTestId("estimate-confirm")).toBeNull());

    // Remembered invalid model/level fallback & model sliders
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "mock-image-hq", resolution: "4k", quality: "high" }));
    const f2 = mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }) });
    await openConfirm();
    expect(f2.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ model: "mock-image-hq", resolution: "1k", quality: "high" });
    fireEvent.change(screen.getAllByTestId("gen-model")[0]!, { target: { value: "mock-image-lite" } });
    expect((screen.getByTestId("make-settings-chip") as HTMLButtonElement).disabled).toBe(true);

    // Chat card level change + old expired card + failed Run -> Check price + Remix level change
    cleanup(); __resetAgentStores(); resetGenOptionsCache(); localStorage.clear();
    let starts = 0;
    const f3 = mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }), "POST /api/generate": () => (starts++ === 0 ? json({ error: "nope", code: "provider_failed" }, 502) : json({ job: jobOf({ mode: "remix" }) }, 202)) });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({ resolution: "1k" }), request: REQ }} live />);
    const card = screen.getByTestId("agent-estimate-card");
    await within(card).findByTestId("gen-level"); level(card, 1);
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-run").textContent).toBe("Run · 2 credits"));
    fireEvent.click(within(card).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-run").textContent).toBe("Check price"));
    cleanup();
    render(<Part part={{ kind: "estimate", callId: "old", estimate: estimateOf({ model: "mock-image", credits: 1 }), request: { mode: "generate", prompt: "p", sources: [] } }} live={false} />);
    expect(screen.getByTestId("agent-estimate-status").textContent).toContain("This estimate expired");
    cleanup();
    const rc = await openRemixConfirm(); await within(rc).findByTestId("gen-level"); level(rc, 1);
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("2 credits"));
    fireEvent.click(runBtn());
    await waitFor(() => expect(f3.find("POST", "/api/generate")).toHaveLength(2));
    expect(f3.find("POST", "/api/generate")[1]!.body).toMatchObject({ mode: "remix", resolution: "2k", maxCredits: 2 });
  });

  it("handles dock image draft outside press, close during slow estimate/running job, Cancel focus return, and storeChoice storage errors", async () => {
    const gate = deferred<void>();
    mockFetch({ "POST /api/generate/estimate": async (c) => (await gate.promise, json({ estimate: priced(c.body as Body) })) });
    renderLayer(); openMake(); await screen.findByTestId("gen-model");
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.pointerDown(document.body);
    expect(screen.getByTestId("prompt-bar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("prompt-generate"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await act(async () => gate.resolve());
    fireEvent.click(screen.getByTestId("agent-tools-toggle"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();

    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }), "POST /api/generate": () => json({ job: jobOf({ status: "in_progress" }) }, 202), "GET /api/generate/*": () => json({ job: jobOf({ status: "in_progress" }) }) });
    await openConfirm();
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("prompt-input")));
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    fireEvent.click(runBtn()); await waitFor(() => expect(screen.getByTestId("generation-status")).toBeTruthy());
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    expect(screen.getByTestId("generation-status")).toBeTruthy();

    // storeChoice in-memory fallback when localStorage throws
    localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "old", resolution: null, quality: null }));
    const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    storeChoice({ model: "new-model", resolution: "2k", quality: null });
    expect(storedChoice()).toEqual({ model: "new-model", resolution: "2k", quality: null });
    expect(storedChoice()).toBe(storedChoice());
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new DOMException("blocked", "SecurityError"); });
    storeChoice({ model: "blocked", resolution: null, quality: "high" });
    expect(storedChoice()).toEqual({ model: "blocked", resolution: null, quality: "high" });
    setSpy.mockRestore();
  });
});

describe("charges, start lock, held recovery, provider change, and paidRun gate", () => {
  it.each([
    ["canvas", "success"], ["canvas", "failure"], ["remix", "success"], ["remix", "failure"], ["card", "success"], ["card", "failure"],
  ] as const)("shows above-quote charge on %s (%s)", async (surface, status) => {
    const job: GenJob = jobOf({ status, mode: surface === "remix" ? "remix" : "generate", credits: 2, chargedCredits: 9, ...(status === "failure" ? { errorCode: "bad_result" as const } : {}) });
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { credits: 2 }) }), "POST /api/generate": () => json({ job: jobOf({ status: "in_progress", credits: 2 }) }, 202), "GET /api/generate/*": () => json({ job }) });
    const { box, runId } = await openSurface(surface, priced({ resolution: "1k" }, { credits: 2 }));
    fireEvent.click(within(box).getByTestId(runId));
    expect((await screen.findByTestId("generation-charged", {}, { timeout: 4000 })).textContent).toBe("Charged 9 credits (estimate 2)");
  });

  it("GenerationCard shows above-quote charge; paidRun=false disables Run on every surface; 403 paid_run_off is ordinary error; options refetch times out at 10s", async () => {
    render(<GenerationCard job={jobOf({ status: "success", credits: 2, chargedCredits: 9 })} />);
    expect(screen.getByTestId("agent-generation-charged").textContent).toBe("Charged 9 credits (estimate 2)");

    for (const surface of ["canvas", "remix", "card"] as const) {
      cleanup(); __resetAgentStores(); resetGenOptionsCache();
      const f = mockFetch({ "GET /api/generate/options": () => json({ options: { ...MOCK_OPTIONS, provider: "higgsfield" as const, paidRun: false } }), "POST /api/generate/estimate": () => json({ estimate: priced() }), "POST /api/generate": () => json({ job: jobOf() }, 202) });
      const { box, runId } = await openSurface(surface);
      await within(box).findByTestId("gen-model");
      const btn = within(box).getByTestId(runId) as HTMLButtonElement;
      expect(btn.disabled).toBe(true);
      expect(within(box).getByTestId("paid-run-off").textContent).toBe(OFF);
      fireEvent.click(btn);
      expect(f.find("POST", "/api/generate")).toHaveLength(0);
    }

    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const f403 = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: priced() }), "POST /api/generate": () => json({ error: OFF, code: "paid_run_off" }, 403) });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced(), request: REQ }} live />);
    fireEvent.click(screen.getByTestId("agent-estimate-run"));
    await waitFor(() => expect(screen.getByTestId("agent-estimate-status").textContent).toBe(OFF));
    expect(screen.queryByTestId("generation-held-clear")).toBeNull();
    expect(f403.find("POST", "/api/generate")).toHaveLength(1);

    vi.useFakeTimers();
    mockFetch({ "GET /api/generate/options": (c) => new Promise<Response>((_, rej) => c.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")))) });
    let out: unknown = "pending";
    void refreshGenOptions().then((o) => (out = o));
    await vi.advanceTimersByTimeAsync(9_999); expect(out).toBe("pending");
    await vi.advanceTimersByTimeAsync(2); expect(out).toBeNull();
  });

  it("enforces start lock, held state for unclear answers vs definite 402/409 provider change, re-entry safety, and pre-G1/history cards", async () => {
    // Re-entry + start lock
    const held = heldStart();
    const f = mockFetch({ "POST /api/generate": held.route, "GET /api/generate/*": () => json({ job: jobOf({ status: "in_progress" }) }) });
    const { result } = renderHook(() => useGeneration({ pollMs: 50 }));
    act(() => void result.current.start({ mode: "generate", prompt: "a", sources: [] }, priced()));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    act(() => { result.current.reset(); void result.current.start({ mode: "generate", prompt: "b", sources: [] }, priced()); void result.current.ask({ mode: "generate", prompt: "c", sources: [] }); });
    expect(result.current.flow.phase).toBe("starting");
    await held.release();
    await waitFor(() => expect(result.current.flow.phase).toBe("running"));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);

    // Unclear answers -> held until I checked; definite 402 -> error
    for (const answer of [() => Promise.reject(new TypeError("down")), () => new Response("<html>", { status: 202 }), () => new Response("bad gw", { status: 502 })]) {
      cleanup(); __resetAgentStores();
      mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }), "POST /api/generate": answer });
      await openConfirm(); fireEvent.click(runBtn());
      await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("held"));
      fireEvent.click(screen.getByTestId("generation-held-clear"));
      await waitFor(() => expect(screen.queryByTestId("generation-status")).toBeNull());
    }
    cleanup(); __resetAgentStores();
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }), "POST /api/generate": () => json({ error: "cap", code: "cap_exceeded" }, 402) });
    await openConfirm(); fireEvent.click(runBtn());
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("error"));

    // 409 provider change refetches options table and re-prices (and preserves unnamed level on frameRequest)
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    let tables = 0;
    const fProv = mockFetch({
      "GET /api/generate/options": () => json({ options: tables++ ? publicOptions(HIGGSFIELD_TABLE, true) : MOCK_OPTIONS }),
      "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }),
      "POST /api/generate": () => json({ error: "provider changed", code: "estimate_changed" }, 409),
    });
    await openConfirm(); fireEvent.click(runBtn());
    await waitFor(() => expect(fProv.find("GET", "/api/generate/options")).toHaveLength(2));
    await waitFor(() => expect(fProv.find("POST", "/api/generate/estimate")).toHaveLength(2));
    expect(fProv.find("POST", "/api/generate/estimate")[1]!.body).toMatchObject({ model: "nano_banana_2", resolution: "2k" });
    expect(cachedGenOptions()?.provider).toBe("higgsfield");

    // Pre-G1 card (no aspect) reprices on Run; history card over cap keeps Run disabled
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const fOld = mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }), "POST /api/generate": () => json({ job: jobOf() }, 202), [`GET /api/generate/${"a_" + "f".repeat(32)}`]: () => json({ key: { status: "unused" } }) });
    render(<Part part={{ kind: "estimate", callId: "old", estimate: { ...priced({}), aspect: undefined }, request: REQ }} live />);
    fireEvent.click(screen.getByTestId("agent-estimate-run"));
    await waitFor(() => expect(fOld.find("POST", "/api/generate/estimate")).toHaveLength(1));
    expect(fOld.find("POST", "/api/generate")).toHaveLength(0);
    cleanup();
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: priced({}, { allowed: false, reason: "daily cap", approvalKey: "a_" + "f".repeat(32) }), request: REQ }} live={false} />);
    await waitFor(() => expect((screen.getByTestId("agent-estimate-run") as HTMLButtonElement).disabled).toBe(true));

    // reprice keeps unnamed frameRequest level unnamed
    const fRep = mockFetch({ "GET /api/generate/options": () => json({ options: MOCK_OPTIONS }), "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body, { resolution: "2k" }) }) });
    const h = renderHook(() => useGeneration());
    await act(() => h.result.current.reprice({ mode: "generate", prompt: "poster", sources: [], model: "mock-image-1", canvas: { canvasId: "main", frameId: "f1" } }, undefined));
    expect(fRep.find("POST", "/api/generate/estimate")[0]!.body).not.toHaveProperty("resolution");
  });

  it.each(["job", "unused", "unknown"] as const)("single-run reload recovery when server reports %s", async (outcome) => {
    const key = "a_" + "9".repeat(32), req = { mode: "generate" as const, prompt: "paid", sources: [] };
    let answer = false, attempts = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => (++attempts === 1 ? Promise.reject(new Error("lost")) : json({ job: jobOf({ status: "success", approvalKey: key }) }, 202)),
      [`GET /api/generate/${key}`]: () => !answer ? json({ error: "503" }, 503) : json({ key: outcome === "job" ? { status: "job", job: jobOf({ status: "success", approvalKey: key }) } : { status: outcome } }),
    });
    const first = renderHook(() => useGeneration({ scope: "test-reload" }));
    await act(() => first.result.current.ask(req)); await act(() => first.result.current.run());
    expect(first.result.current.flow.phase).toBe("held");
    first.unmount(); __resetKeys(); keyTiming.backoffMs = 5;
    const reloaded = renderHook(() => useGeneration({ scope: "test-reload" }));
    await waitFor(() => expect(reloaded.result.current.flow.phase).toBe("held"));
    answer = true;
    if (outcome === "unknown") {
      await waitFor(() => expect(reloaded.result.current.flow).toMatchObject({ phase: "error", expired: true }));
      expect(Object.keys(sessionStorage).filter((k) => k.startsWith("stash.gen.submitted:"))).toEqual([]);
    } else {
      await waitFor(() => expect(reloaded.result.current.flow.phase).toBe(outcome === "job" ? "done" : "retry"));
      if (outcome === "unused") { await act(() => reloaded.result.current.retry()); expect(f.find("POST", "/api/generate")).toHaveLength(2); }
    }
  });

  it("isolates saved confirmation across actor/workspace changes, dismisses 402 Retry, and retains job across failed poll", async () => {
    const key = "a_" + "8".repeat(32), req = { mode: "generate" as const, prompt: "paid", sources: [] };
    const orig = JSON.stringify(["personal", "owner"]), otherId = JSON.stringify(["personal", "other"]);
    const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }), "POST /api/generate": () => Promise.reject(new Error("lost")), [`GET /api/generate/${key}`]: () => json({ key: { status: "unused" } }) });
    const mount = (authorityKey: string | null, openActorKey?: string) => renderHook(() => useGeneration({ scope: "library" }), { wrapper: ({ children }) => <AgentCapabilityProvider capabilities={{ agent: true, generation: true, authorityKey, openActorKey }}>{children}</AgentCapabilityProvider> });
    const a = mount(orig); await act(() => a.result.current.ask(req)); await act(() => a.result.current.run()); a.unmount(); __resetKeys();
    const b = mount(otherId); expect(b.result.current.flow.phase).toBe("idle"); expect(f.find("GET", `/api/generate/${key}`)).toHaveLength(0); b.unmount();
    const c = mount(orig); await waitFor(() => expect(c.result.current.flow.phase).toBe("retry")); c.unmount();

    // Failed poll retains accepted job & finishes (audit 13)
    sessionStorage.clear(); __resetKeys(); keyTiming.pollMs = 20;
    const ready = deferred<void>(); let polls = 0;
    mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }), "POST /api/generate": () => json({ job: jobOf({ approvalKey: key }) }, 202), [`GET /api/generate/${JOB_ID}`]: async () => (++polls === 1 ? json({ error: "503" }, 503) : (await ready.promise, json({ job: jobOf({ status: "success", approvalKey: key }) }))) });
    const h = renderHook(() => useGeneration({ scope: "test-poll", pollMs: 20 }));
    await act(() => h.result.current.ask(req)); await act(() => h.result.current.run());
    try { await waitFor(() => expect(h.result.current.flow).toMatchObject({ phase: "running", unknown: true, job: { id: JOB_ID } })); } finally { ready.resolve(); }
    await waitFor(() => expect(h.result.current.flow).toMatchObject({ phase: "done", job: { id: JOB_ID, status: "success" } }), { timeout: 4000 });
  });
});
