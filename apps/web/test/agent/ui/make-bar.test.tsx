import type { GenEstimate, GenInputSlot, GenJob, GenOptions } from "@stash/schema";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { keyTiming } from "@/agent-ui/key-state";
import { livePriceTiming } from "@/agent-ui/makeBar";
import { __resetRunAll } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { deferred, estimateOf, jobOf, json, mockFetch, type Call } from "./helpers";
import { node, openMake, renderLayer } from "./layer";

const slots = (sources: number): GenInputSlot[] => [{ id: "prompt", label: "Prompt", max: 1, requiredIn: ["generate", "remix"] }, { id: "sources", label: "Source images", max: sources, requiredIn: ["remix"] }];
const CATALOG: GenOptions = {
  provider: "mock", paidRun: true, livePrice: true, defaults: { generate: "alpha", remix: "alpha" },
  models: [
    { id: "alpha", label: "Alpha", kind: "image", modes: ["generate", "remix"], resolution: { values: ["1k", "2k", "4k"], default: "1k" }, quality: null, maxSources: 4, settings: [{ id: "resolution", label: "Level", values: ["1k", "2k", "4k"], default: "1k", level: true }], slots: slots(4), limits: { promptMax: 4000, sourcesMax: 4, sideMin: 256, sideMax: 4096 } },
    { id: "beta", label: "Beta", kind: "image", modes: ["generate", "remix"], resolution: { values: ["1k"], default: "1k" }, quality: { values: ["low", "high"], default: "low" }, maxSources: 1, settings: [{ id: "resolution", label: "Level", values: ["1k"], default: "1k", level: true }, { id: "quality", label: "Quality", values: ["low", "high"], default: "low" }], slots: slots(1), limits: { promptMax: 1000, sourcesMax: 1, sideMin: 256, sideMax: 2048 } },
  ],
};

type Body = { model?: string; resolution?: string; quality?: string; canvas?: unknown; preview?: boolean };
const STEP: Record<string, number> = { "1k": 1, "2k": 2, "4k": 3, low: 1, high: 5 };
const creditsOf = (b: Body) => (b.model === "beta" ? 10 * STEP[b.quality ?? "low"]! : STEP[b.resolution ?? "1k"]!);
const hex = (p: string, i: number) => p + i.toString(16).padStart(32, "0");
type Approved = { key: string; model: string; resolution: string | null; quality: string | null; aspect: string; credits: number; provider: string };

function server(o: { cap?: { spentToday: number; dailyCap: number }; spent?: number; dailyCap?: number; start?: (n: number) => Response | Promise<Response> | null; estimate?: (c: Call) => Promise<Response> | Response | null; get?: (c: Call) => Promise<Response> | Response | null } = {}) {
  let keys = 0, starts = 0;
  const issued = new Map<string, Omit<Approved, "key">>(), used = new Set<string>();
  const job = (key: string, over: Partial<GenJob> = {}): GenJob => jobOf({ id: hex("g_", parseInt(key.slice(2), 16)), approvalKey: key, canvasId: "main", credits: 1, ...over });
  const f = mockFetch({
    "GET /api/generate/options": () => json({ options: CATALOG, cap: o.cap ?? { spentToday: 0, dailyCap: o.dailyCap ?? 20 } }),
    "POST /api/generate/estimate": (c) => {
      const custom = o.estimate?.(c);
      if (custom) return custom;
      const b = c.body as Body;
      const est: GenEstimate = estimateOf({ model: b.model ?? "alpha", resolution: b.model === "beta" ? "1k" : (b.resolution ?? "1k"), quality: b.quality ?? null, aspect: "16:9", credits: creditsOf(b), spentToday: o.spent ?? 0, dailyCap: o.dailyCap ?? 20, ...(b.preview ? {} : { approvalKey: hex("a_", ++keys) }) });
      if (est.approvalKey) issued.set(est.approvalKey, { provider: est.provider, model: est.model, resolution: est.resolution ?? null, quality: est.quality ?? null, aspect: est.aspect!, credits: est.credits });
      return json({ estimate: est });
    },
    "POST /api/generate": async (c) => {
      const refused = await o.start?.(++starts);
      if (refused) return refused;
      const body = c.body as { approved: Approved & { sourceCount?: number }; maxCredits?: number; model?: string; resolution?: string; quality?: string }, a = body.approved, want = issued.get(a.key);
      const { key: _k, sourceCount, ...tuple } = a;
      const asked = { model: body.model, resolution: body.resolution ?? null, quality: body.quality ?? null, maxCredits: body.maxCredits, sourceCount };
      if (!want || used.has(a.key) || JSON.stringify(tuple) !== JSON.stringify({ provider: want.provider, model: want.model, resolution: want.resolution, quality: want.quality, aspect: want.aspect, credits: want.credits }) || JSON.stringify(asked) !== JSON.stringify({ model: want.model, resolution: want.resolution, quality: want.quality, maxCredits: want.credits, sourceCount: 0 }))
        return json({ error: "the estimate changed", code: "estimate_changed" }, 409);
      used.add(a.key);
      return json({ job: job(a.key) }, 202);
    },
    "GET /api/generate/*": (c) => {
      const custom = o.get?.(c);
      if (custom) return custom;
      const id = c.url.split("/").pop()!.split("?")[0]!;
      if (id.startsWith("a_")) return json({ key: used.has(id) ? { status: "job", job: job(id) } : { status: "unused" } });
      return json({ job: job(hex("a_", parseInt(id.slice(2), 16)), { id, status: "success", landing: { placed: true, reason: null } }) });
    },
  });
  return { ...f, confirmAsks: () => f.find("POST", "/api/generate/estimate").filter((c) => !(c.body as Body).preview), priceAsks: () => f.find("POST", "/api/generate/estimate").filter((c) => (c.body as Body).preview), issued, used, starts: () => f.find("POST", "/api/generate") };
}

const reset = () => { cleanup(); vi.unstubAllGlobals(); __resetAgentStores(); sessionStorage.clear(); __resetRunAll(); resetGenOptionsCache(); localStorage.clear(); livePriceTiming.delayMs = 1; keyTiming.pollMs = 5; keyTiming.backoffMs = 5; };
beforeEach(reset);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); livePriceTiming.delayMs = 400; keyTiming.pollMs = 1500; keyTiming.backoffMs = 1000; });

const chip = () => screen.getByTestId("make-settings-chip") as HTMLButtonElement;
const price = () => screen.queryByTestId("make-price")?.textContent ?? null;
const type = (v: string) => fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: v } });
const setCount = (n: number) => fireEvent.change(screen.getByTestId("make-count"), { target: { value: String(n) } });
const pickModel = (id: string) => fireEvent.change(screen.getByTestId("gen-model"), { target: { value: id } });
const run = () => fireEvent.click(screen.getByTestId("estimate-run"));
const pillText = () => screen.getByTestId("make-batch-status").textContent ?? "";
const lost = () => Promise.reject(new TypeError("network down"));

async function openBar(props: Parameters<typeof renderLayer>[0] = {}) { renderLayer(props); openMake(); await screen.findByTestId("gen-model"); }
async function openCount(n: number, props: Parameters<typeof renderLayer>[0] = {}) { await openBar(props); type("a red chair"); setCount(n); fireEvent.click(screen.getByTestId("prompt-generate")); return screen.findByTestId("estimate-confirm"); }
function lostThenFound(down: { reads: boolean }, job1: Partial<GenJob> = { status: "success", chargedCredits: 9, landing: { placed: true, reason: null } }) {
  return (c: Call) => {
    const id = c.url.split("/").pop()!.split("?")[0]!, j1 = () => jobOf({ id: hex("g_", 1), approvalKey: hex("a_", 1), canvasId: "main", credits: 1, ...job1 });
    if (id.startsWith("a_")) return down.reads ? lost() : id === hex("a_", 1) ? json({ key: { status: "job", job: j1() } }) : null;
    return id === hex("g_", 1) ? json({ job: j1() }) : null;
  };
}

describe("make bar: catalog, settings, kinds, remix & keyboard", () => {
  it("renders model marks, settings/limits from catalog, drops unsupported settings on switch, enforces promptMax, and handles Escape", async () => {
    const models = [...CATALOG.models, ...[["nano_banana_2", "Nano Banana Pro"], ["gpt_image_2", "GPT Image 2"], ["text2image_soul_v2", "Higgsfield Soul 2.0"]].map(([id, label]) => ({ ...CATALOG.models[0]!, id, label }))];
    mockFetch({ "GET /api/generate/options": () => json({ options: { ...CATALOG, models } }) });
    await openBar();
    const select = screen.getByRole("combobox", { name: "Image model" });
    for (const [m, file] of [["nano_banana_2", "google-gemini.png"], ["gpt_image_2", "openai.svg"], ["text2image_soul_v2", "higgsfield.png"]] as const) {
      expect(select.querySelector(`option[value="${m}"] img`)?.getAttribute("src")).toBe(`/brand/models/${file}`);
      pickModel(m);
      expect(select.parentElement!.querySelector(":scope > img")?.getAttribute("src")).toBe(`/brand/models/${file}`);
    }
    pickModel("beta");
    expect(select.parentElement!.querySelector(":scope > img")).toBeNull();

    reset();
    const f = server();
    await openBar();
    expect(screen.getByTestId("make-limits").textContent).toBe("Level 1K–4K · up to 4 source images · prompt up to 4,000 characters");
    expect(chip().textContent).toBe("1K");
    fireEvent.click(chip());
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "2" } });
    expect(chip().textContent).toBe("4K");
    // Escape on slider & open chip closes settings, keeps bar open, focuses chip
    screen.getByTestId("gen-level").focus();
    fireEvent.keyDown(screen.getByTestId("gen-level"), { key: "Escape" });
    expect(screen.queryByTestId("make-settings")).toBeNull();
    expect(document.activeElement).toBe(chip());
    fireEvent.click(chip()); chip().focus(); fireEvent.keyDown(chip(), { key: "Escape" });
    expect(screen.queryByTestId("make-settings")).toBeNull();

    pickModel("beta");
    expect(screen.getByTestId("make-limits").textContent).toBe("Level 1K · Quality Low–High · up to 1 source image · prompt up to 1,000 characters");
    expect(chip().textContent).toBe("1K · Low");
    type("b".repeat(1050));
    expect((screen.getByTestId("prompt-input") as HTMLTextAreaElement).value.length).toBe(1050);
    expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(true);
    type(""); pickModel("alpha"); type("a red chair");
    await waitFor(() => expect(price()).toBe("· 1 credit"));
    expect(f.priceAsks().at(-1)!.body).not.toHaveProperty("quality");

    // Enter submits with count; Escape closes bar & focuses toggle
    setCount(2);
    fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks()).toHaveLength(2);
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    const box = screen.getByTestId("prompt-input");
    box.focus(); fireEvent.keyDown(box, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("agent-image-toggle"));
  });

  it("keeps Video off even with video catalog rows, handles Remix vs generate-only model (W4), and no empty status slot (NN1)", async () => {
    const withVideo: GenOptions = { ...CATALOG, models: [...CATALOG.models, { ...CATALOG.models[0]!, id: "vid", label: "Vid", kind: "video" }] };
    mockFetch({ "GET /api/generate/options": () => json({ options: withVideo }) });
    await openBar();
    const video = screen.getByTestId("make-kind-video");
    expect(video.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(video);
    expect(video.getAttribute("aria-checked")).toBe("false");
    expect([...(screen.getByTestId("gen-model") as HTMLSelectElement).options].map((o) => o.value)).not.toContain("vid");
    expect(screen.queryByTestId("make-status-slot")).toBeNull();

    // W4: generate-only pick stays on screen for Generate; Remix uses remix-capable model; Remix count is always 1
    reset();
    const GAMMA = { ...CATALOG.models[0]!, id: "gamma", label: "Gamma", modes: ["generate" as const], maxSources: 0, slots: slots(0), limits: { promptMax: 4000, sourcesMax: 0, sideMin: 256, sideMax: 4096 } };
    CATALOG.models.push(GAMMA);
    try {
      const f = server();
      localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "gamma", resolution: "2k", quality: null }));
      await openBar({ nodes: [node("img")], selectedNodeIds: ["img"] });
      expect(screen.getByTestId("make-remix-model").textContent).toBe("Gamma cannot remix: Remix uses Alpha.");
      type("make it blue"); setCount(3);
      await waitFor(() => expect(price()).not.toBe("· …"));
      expect((f.priceAsks().at(-1)!.body as Body).model).toBe("gamma");
      fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
      expect(f.confirmAsks().at(-1)!.body).toMatchObject({ mode: "generate", model: "gamma" });
      fireEvent.click(screen.getByTestId("estimate-cancel"));
      fireEvent.click(screen.getByTestId("remix-button")); await screen.findByTestId("estimate-confirm");
      expect(f.confirmAsks().at(-1)!.body).toMatchObject({ mode: "remix", model: "alpha", sources: [{ itemId: "item-img", part: null }] });
      expect(screen.getByTestId("estimate-run").textContent).not.toContain("Run 3");
    } finally { CATALOG.models.pop(); }
  });
});

describe("make bar: live price & single-flight preview coordinator (W2, N1, NW1)", () => {
  it("scales live price by count without refetching, shows pending when changed during confirm, and handles unknown price", async () => {
    const f = server();
    await openBar();
    expect(price()).toBeNull();
    type("a red chair"); await waitFor(() => expect(price()).toBe("· 1 credit"));
    fireEvent.click(chip()); fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "1" } });
    await waitFor(() => expect(price()).toBe("· 2 credits"));
    const asked = f.priceAsks().length;
    setCount(3); expect(price()).toBe("· 6 credits"); expect(f.priceAsks().length).toBe(asked);
    pickModel("beta"); await waitFor(() => expect(price()).toBe("· 30 credits"));
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    fireEvent.change(within(screen.getByTestId("prompt-bar")).getByTestId("gen-model"), { target: { value: "alpha" } });
    expect(price()).toBe("· …");

    reset();
    const f2 = server({ estimate: (c) => ((c.body as Body).canvas ? null : json({ error: "down", code: "provider_failed" }, 502)) });
    await openBar(); type("a red chair");
    await waitFor(() => expect(price()).toBe("· price unknown"));
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    expect(f2.starts()).toHaveLength(0);
  });

  it("keeps one preview in flight across setting changes, close/reopen, and A->B->C typing (coalesces B)", async () => {
    const gate = deferred<void>();
    let first = true, open = 0, most = 0;
    const f = server({
      estimate: (c) => {
        if (!(c.body as Body).preview) return null;
        most = Math.max(most, ++open);
        if (!first) return (open--, null);
        first = false;
        return gate.promise.then(() => (open--, json({ estimate: estimateOf({ model: "alpha", resolution: "1k", credits: 99 }) })));
      },
    });
    await openBar(); type("a red chair");
    await waitFor(() => expect(f.priceAsks()).toHaveLength(1));
    fireEvent.click(chip());
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "1" } });
    await act(() => new Promise((r) => setTimeout(r, 10)));
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "2" } });
    await act(() => new Promise((r) => setTimeout(r, 10)));
    expect(f.priceAsks()).toHaveLength(1);
    expect(price()).toBe("· …");
    await act(async () => { gate.resolve(); await gate.promise; });
    await waitFor(() => expect(price()).toBe("· 3 credits"));
    expect(f.priceAsks().map((c) => (c.body as Body).resolution)).toEqual(["1k", "4k"]);
    expect(most).toBe(1);

    // Close & reopen during slow preview + A/B/C coalescing
    reset(); livePriceTiming.delayMs = 40;
    const g2 = deferred<void>();
    const f2 = server({ estimate: (c) => (c.body as Body).preview && f2.priceAsks().length === 1 ? g2.promise.then(() => json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: 1 }) })) : null });
    await openBar(); type("A");
    await waitFor(() => expect(f2.priceAsks()).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    fireEvent.click(screen.getByTestId("agent-image-toggle")); await screen.findByTestId("prompt-bar");
    type("B"); await act(() => new Promise((r) => setTimeout(r, 60)));
    type("C");
    await act(async () => { g2.resolve(); await g2.promise; });
    await waitFor(() => expect(f2.priceAsks().map((c) => (c.body as { prompt: string }).prompt)).toEqual(["A", "C"]));
  });
});

describe("make bar: batch count, approval tuples, mixed/refused quotes, charges & holds", () => {
  it("runs count-3 batch with exact approved tuples, double-click safety, cancel focus return, count-change drop, and 429/409 partial stop", async () => {
    const f = server({ dailyCap: 200 });
    await openBar(); pickModel("beta"); fireEvent.click(chip()); fireEvent.change(screen.getByTestId("gen-quality"), { target: { value: "1" } });
    type("a red chair"); setCount(3);
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-credits").textContent).toBe("3 × 50 credits = 150 credits");
    run(); run(); fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("3 started"));
    const bodies = f.starts().map((c) => c.body as { model: string; resolution: string; quality: string; maxCredits: number; approved: Approved });
    expect(bodies).toHaveLength(3);
    expect(new Set(bodies.map((b) => b.approved.key))).toEqual(new Set(f.issued.keys()));
    for (const b of bodies) expect(b).toMatchObject({ model: "beta", resolution: "1k", quality: "high", maxCredits: 50, approved: { credits: 50, aspect: "16:9" } });

    // Cancel returns focus; count change drops confirm
    reset(); const f2 = server();
    await openCount(1); setCount(3);
    await waitFor(() => expect(screen.queryByTestId("estimate-confirm")).toBeNull());
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    expect(document.activeElement).toBe(screen.getByTestId("prompt-input"));
    expect(f2.starts()).toHaveLength(0);

    // 429 and 409 estimate_changed stop remaining sends cleanly
    for (const [err, want] of [
      [json({ error: "4 generations are already running; start this one when one finishes" }, 429), "1 started; 2 not started. 4 generations are already running; start this one when one finishes"],
      [json({ error: "the estimate changed", code: "estimate_changed" }, 409), "1 started; 2 not started. The price changed; estimate again."],
    ] as const) {
      reset(); const fe = server({ start: (n) => (n === 2 ? err.clone() : null) });
      await openCount(3); run();
      await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe(want));
      expect(fe.starts()).toHaveLength(2);
    }
  });

  it("handles daily cap (in confirm & at Run), mixed quotes (W3), repeated approval keys, disallowed quote (NW2), and server 400", async () => {
    server({ spent: 18 });
    const c1 = await openCount(3);
    expect(c1.textContent).toContain("3 pictures cost 3 credits; 2 are left today.");
    expect((screen.getByTestId("estimate-run") as HTMLButtonElement).disabled).toBe(true);

    reset(); const fCap = server({ cap: { spentToday: 19, dailyCap: 20 } });
    await openCount(2); run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("2 pictures cost 2 credits; 1 is left today."));
    expect(fCap.starts()).toHaveLength(0);

    // Mixed quotes show each line + total
    reset(); let idx = 0;
    server({ estimate: (c) => (c.body as Body).preview ? null : json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: [2, 3, 2][idx]!, spentToday: 0, dailyCap: 20, approvalKey: hex("a_", 100 + idx++) }) }) });
    const c2 = await openCount(3);
    expect(screen.getAllByTestId("estimate-line").map((l) => l.textContent)).toEqual(["1. mock · Alpha · 1K2 credits", "2. mock · Alpha · 1K3 credits", "3. mock · Alpha · 1K2 credits"]);
    expect(screen.getByTestId("estimate-credits").textContent).toBe("Total 7 credits");
    expect(c2.textContent).not.toContain("×");

    // Repeated key refused before confirm; disallowed 3rd quote disables Run
    reset(); server({ estimate: (c) => (c.body as Body).preview ? null : json({ estimate: estimateOf({ model: "alpha", aspect: "16:9", credits: 1, approvalKey: hex("a_", 7) }) }) });
    await openBar(); type("a red chair"); setCount(2); fireEvent.click(screen.getByTestId("prompt-generate"));
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("The server sent the same approval key twice; nothing started."));

    reset(); let j = 0;
    server({ estimate: (c) => (c.body as Body).preview ? null : json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: 1, spentToday: 0, dailyCap: 20, approvalKey: hex("a_", 200 + j), ...(j++ === 2 ? { allowed: false, reason: "Today's cap is reached." } : {}) }) }) });
    await openCount(3);
    expect((screen.getByTestId("estimate-run") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("estimate-reason").textContent).toBe("Today's cap is reached.");

    reset(); server({ estimate: (c) => ((c.body as Body).canvas ? json({ error: "this model does not offer 8k", code: "bad_choice" }, 400) : null) });
    await openBar(); type("a red chair"); setCount(2); fireEvent.click(screen.getByTestId("prompt-generate"));
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toContain("8k"));
  });

  it("handles holds for batch & count-1 (B1), above-quote charges & refused placement (B2), draft isolation (W5), and live pill reconciliation (NB2, NW3)", async () => {
    // B1 batch hold -> blocks paid asks until I checked
    const f = server({ start: (n) => (n === 2 ? lost() : null), get: (c) => (c.url.includes("/a_") ? lost() : null) });
    await openCount(3); run();
    const pill = await screen.findByTestId("make-batch-status");
    await waitFor(() => expect(pill.getAttribute("data-held")).toBe("true"));
    expect(pillText()).toContain("1 started; 1 unknown; 1 not sent.");
    expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(true);
    expect(f.starts()).toHaveLength(2);
    fireEvent.click(screen.getByTestId("make-batch-held-clear"));
    await waitFor(() => expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(false));

    // B1 count-1 hold -> blocks new estimates then retries same approval
    reset(); let unused = false;
    const f1 = server({ start: (n) => (n === 1 ? lost() : null), get: (c) => (c.url.includes("/a_") ? (unused ? json({ key: { status: "unused" } }) : lost()) : null) });
    await openCount(1); run();
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("held"));
    expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(true);
    unused = true;
    fireEvent.click(await screen.findByTestId("generation-retry"));
    await waitFor(() => expect(f1.starts()).toHaveLength(2));
    expect(f1.starts()[1]!.body).toEqual(f1.starts()[0]!.body);

    // B2 charges & failure survive toggling bar; unplaced reason shown (audit 12)
    reset();
    server({ get: (c) => { const id = c.url.split("/").pop()!.split("?")[0]!; if (!id.startsWith("g_")) return null; const n = parseInt(id.slice(2), 16); return json({ job: jobOf({ id, approvalKey: hex("a_", n), canvasId: "main", credits: 1, chargedCredits: 9, ...(n === 1 ? { status: "success", landing: { placed: false, reason: "made, not placed: the placeholder is gone" } } : { status: "failure", errorCode: null }) }) }); } });
    await openCount(2); run();
    await waitFor(() => expect(screen.getAllByTestId("generation-charged")).toHaveLength(2));
    expect(pillText()).toContain("1 saved to the library (made, not placed: the placeholder is gone)");
    expect(pillText()).toContain("1 failed");
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(screen.getAllByTestId("generation-charged")).toHaveLength(2);

    // W5: count-1 finish leaves newer prompt + open count-3 confirm intact
    reset(); let finish = false;
    server({ get: (c) => { const id = c.url.split("/").pop()!.split("?")[0]!; return id.startsWith("g_") ? json({ job: jobOf({ id, approvalKey: hex("a_", parseInt(id.slice(2), 16)), canvasId: "main", credits: 1, status: finish ? "success" : "in_progress" }) }) : null; } });
    await openCount(1); run();
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
    type("a blue chair"); setCount(3); fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    finish = true;
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("done"), { timeout: 5000 });
    expect((screen.getByTestId("prompt-input") as HTMLTextAreaElement).value).toBe("a blue chair");
    expect(screen.getByTestId("estimate-run").textContent).toContain("Run 3");

    // NB2 + NW3: unconfirmed key acknowledged, second batch runs, reads recover -> batch 1's charge shows; lost polls read as unknown; unused reads as did not start
    reset(); const down = { reads: true };
    server({ start: (n) => (n === 1 ? lost() : null), get: lostThenFound(down) });
    await openCount(2); run();
    await waitFor(() => expect(screen.getByTestId("make-batch-status").getAttribute("data-held")).toBe("true"));
    fireEvent.click(screen.getByTestId("make-batch-held-clear"));
    await waitFor(() => expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm"); run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("2 started"));
    down.reads = false;
    await waitFor(() => expect(screen.getByTestId("generation-charged").textContent).toBe("Charged 9 credits (estimate 1)"), { timeout: 3000 });
    await waitFor(() => expect(pillText()).toContain("3 ready on the canvas"));

    reset(); const d2 = { reads: true };
    server({ start: (n) => (n === 1 ? lost() : null), get: (c) => (c.url.includes("/a_") && d2.reads ? lost() : null) });
    await openCount(2); run();
    await waitFor(() => expect(screen.getByTestId("make-batch-status").getAttribute("data-held")).toBe("true"));
    d2.reads = false;
    await waitFor(() => expect(screen.getByTestId("make-batch-live").textContent).toBe("Now: 1 did not start"));
    expect(screen.getByTestId("make-batch-status").getAttribute("data-held")).toBe("true");

    reset();
    server({ get: (c) => (c.url.includes("/g_") ? lost() : null) });
    await openCount(2); run();
    await waitFor(() => expect(pillText()).toContain("2 unknown"), { timeout: 3000 });
    expect(pillText()).not.toContain("generating");
  });
});
