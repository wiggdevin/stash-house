/**
 * W2-1b make bar: the dock's image form built only from the catalog the server publishes (a mocked one here, with two
 * models of different settings and limits), the settings chip, the count (N jobs under one cost confirm, through the
 * per-job path), the live price on Generate (newest answer wins), the refusals in words, the Image/Video switch and the
 * keyboard. Real components; every HTTP call is mocked. No library item, provider or paid call is reached.
 * Fix batch 1: the fake server mints a key only for a confirm's estimate (a live price is a preview, no key) and starts
 * only a key it issued, once, with the approved tuple it priced. Tests for B1 (one hold for both count paths), B2 (batch
 * charges and failures), W2 (one preview in flight), W3 (mixed quotes), W4 (one choice), W5, W6, N1 and N2.
 */
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { GenEstimate, GenInputSlot, GenJob, GenOptions } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { keyTiming } from "@/agent-ui/key-state";
import { livePriceTiming } from "@/agent-ui/makeBar";
import { __resetRunAll } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { estimateOf, jobOf, json, mockFetch, type Call } from "./helpers";
import { node, openMake, renderLayer } from "./layer";

const slots = (sources: number): GenInputSlot[] => [
  { id: "prompt", label: "Prompt", max: 1, requiredIn: ["generate", "remix"] },
  { id: "sources", label: "Source images", max: sources, requiredIn: ["remix"] },
];
/** Two models with different settings and limits; no model name or price in the bar comes from anywhere else. */
const CATALOG: GenOptions = {
  provider: "mock",
  paidRun: true,
  livePrice: true,
  defaults: { generate: "alpha", remix: "alpha" },
  models: [
    {
      id: "alpha",
      label: "Alpha",
      kind: "image",
      modes: ["generate", "remix"],
      resolution: { values: ["1k", "2k", "4k"], default: "1k" },
      quality: null,
      maxSources: 4,
      settings: [{ id: "resolution", label: "Level", values: ["1k", "2k", "4k"], default: "1k", level: true }],
      slots: slots(4),
      limits: { promptMax: 4000, sourcesMax: 4, sideMin: 256, sideMax: 4096 },
    },
    {
      id: "beta",
      label: "Beta",
      kind: "image",
      modes: ["generate", "remix"],
      resolution: { values: ["1k"], default: "1k" },
      quality: { values: ["low", "high"], default: "low" },
      maxSources: 1,
      settings: [
        { id: "resolution", label: "Level", values: ["1k"], default: "1k", level: true },
        { id: "quality", label: "Quality", values: ["low", "high"], default: "low" },
      ],
      slots: slots(1),
      limits: { promptMax: 1000, sourcesMax: 1, sideMin: 256, sideMax: 2048 },
    },
  ],
};

type Body = { model?: string; resolution?: string; quality?: string; canvas?: unknown; preview?: boolean };
const STEP: Record<string, number> = { "1k": 1, "2k": 2, "4k": 3, low: 1, high: 5 };
/** The fake price: the level step times the quality step (alpha) or 10 × the quality step (beta). */
const creditsOf = (b: Body) => (b.model === "beta" ? 10 * STEP[b.quality ?? "low"]! : STEP[b.resolution ?? "1k"]!);
const hex = (p: string, i: number) => p + i.toString(16).padStart(32, "0");

type Approved = { key: string; model: string; resolution: string | null; quality: string | null; aspect: string; credits: number; provider: string };
/**
 * A fake server: each confirm estimate mints its own key (a preview mints none); a start runs only a key this server
 * issued, once, with exactly the tuple it priced (else 409 estimate_changed). Each job lands at once.
 */
function server(
  o: {
    cap?: { spentToday: number; dailyCap: number };
    spent?: number;
    /** The daily cap every estimate reports (default 20). */
    dailyCap?: number;
    start?: (n: number) => Response | Promise<Response> | null;
    estimate?: (c: Call) => Promise<Response> | Response | null;
    get?: (c: Call) => Promise<Response> | Response | null;
  } = {},
) {
  let keys = 0;
  let starts = 0;
  const issued = new Map<string, Omit<Approved, "key">>();
  const used = new Set<string>();
  const job = (key: string, over: Partial<GenJob> = {}): GenJob => {
    const i = parseInt(key.slice(2), 16);
    return jobOf({ id: hex("g_", i), approvalKey: key, canvasId: "main", credits: 1, ...over });
  };
  const f = mockFetch({
    "GET /api/generate/options": () => json({ options: CATALOG, cap: o.cap ?? { spentToday: 0, dailyCap: o.dailyCap ?? 20 } }),
    "POST /api/generate/estimate": (c) => {
      const custom = o.estimate?.(c);
      if (custom) return custom;
      const b = c.body as Body;
      const est: GenEstimate = estimateOf({
        model: b.model ?? "alpha",
        resolution: b.model === "beta" ? "1k" : (b.resolution ?? "1k"),
        quality: b.quality ?? null,
        aspect: "16:9",
        credits: creditsOf(b),
        spentToday: o.spent ?? 0,
        dailyCap: o.dailyCap ?? 20,
        ...(b.preview ? {} : { approvalKey: hex("a_", ++keys) }),
      });
      if (est.approvalKey) issued.set(est.approvalKey, { provider: est.provider, model: est.model, resolution: est.resolution ?? null, quality: est.quality ?? null, aspect: est.aspect!, credits: est.credits });
      return json({ estimate: est });
    },
    "POST /api/generate": async (c) => {
      const n = ++starts;
      const refused = await o.start?.(n);
      if (refused) return refused;
      const body = c.body as { approved: Approved & { sourceCount?: number }; maxCredits?: number; model?: string; resolution?: string; quality?: string };
      const a = body.approved;
      const want = issued.get(a.key);
      const { key: _k, sourceCount, ...tuple } = a;
      // The request's own choice and maxCredits must be the issued quote's too, not only the approved tuple (W6).
      const asked = { model: body.model, resolution: body.resolution ?? null, quality: body.quality ?? null, maxCredits: body.maxCredits, sourceCount };
      if (
        !want ||
        used.has(a.key) ||
        JSON.stringify(tuple) !== JSON.stringify({ provider: want.provider, model: want.model, resolution: want.resolution, quality: want.quality, aspect: want.aspect, credits: want.credits }) ||
        JSON.stringify(asked) !== JSON.stringify({ model: want.model, resolution: want.resolution, quality: want.quality, maxCredits: want.credits, sourceCount: 0 })
      )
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
  /** Estimates the cost confirm asked (no preview flag); the live price asks previews. */
  const confirmAsks = () => f.find("POST", "/api/generate/estimate").filter((c) => !(c.body as Body).preview);
  const priceAsks = () => f.find("POST", "/api/generate/estimate").filter((c) => (c.body as Body).preview);
  return { ...f, confirmAsks, priceAsks, issued, used, starts: () => f.find("POST", "/api/generate") };
}

beforeEach(() => {
  __resetAgentStores();
  sessionStorage.clear();
  __resetRunAll();
  resetGenOptionsCache();
  localStorage.clear();
  livePriceTiming.delayMs = 1;
  keyTiming.pollMs = 5;
  keyTiming.backoffMs = 5;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  livePriceTiming.delayMs = 400;
  keyTiming.pollMs = 1500;
  keyTiming.backoffMs = 1000;
});

const chip = () => screen.getByTestId("make-settings-chip") as HTMLButtonElement;
const price = () => screen.queryByTestId("make-price")?.textContent ?? null;
const type = (v: string) => fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: v } });
const setCount = (n: number) => fireEvent.change(screen.getByTestId("make-count"), { target: { value: String(n) } });
const pickModel = (id: string) => fireEvent.change(screen.getByTestId("gen-model"), { target: { value: id } });

async function openBar(props: Parameters<typeof renderLayer>[0] = {}) {
  renderLayer(props);
  openMake();
  await screen.findByTestId("gen-model");
}

describe("make bar: catalog", () => {
  it("uses the supplied marks for model options and the selected name, with a text-only fallback", async () => {
    const models = [
      ...CATALOG.models,
      ...[["nano_banana_2", "Nano Banana Pro"], ["gpt_image_2", "GPT Image 2"], ["text2image_soul_v2", "Higgsfield Soul 2.0"]]
        .map(([id, label]) => ({ ...CATALOG.models[0]!, id, label })),
    ];
    mockFetch({ "GET /api/generate/options": () => json({ options: { ...CATALOG, models } }) });
    await openBar();
    const select = screen.getByRole("combobox", { name: "Image model" });
    const selectedLogo = () => select.parentElement!.querySelector(":scope > img");
    expect(selectedLogo()).toBeNull();
    for (const [model, file] of [["nano_banana_2", "google-gemini.png"], ["gpt_image_2", "openai.svg"], ["text2image_soul_v2", "higgsfield.png"]] as const) {
      const src = `/brand/models/${file}`;
      expect(select.querySelector(`option[value="${model}"] img`)?.getAttribute("src")).toBe(src);
      pickModel(model);
      expect(selectedLogo()?.getAttribute("src")).toBe(src);
      expect(selectedLogo()?.getAttribute("alt")).toBe("");
    }
    pickModel("beta");
    expect(selectedLogo()).toBeNull();
  });

  it("the picker, the limits and the chip come from the catalog; a model switch drops the setting the new model lacks", async () => {
    const f = server();
    await openBar();
    const menu = screen.getByTestId("gen-model") as HTMLSelectElement;
    expect([...menu.options].map((o) => [o.value, o.textContent])).toEqual([
      ["alpha", "Alpha (default)"],
      ["beta", "Beta"],
    ]);
    expect(screen.getByTestId("make-limits").textContent).toBe("Level 1K–4K · up to 4 source images · prompt up to 4,000 characters");
    expect(chip().textContent).toBe("1K");
    expect(screen.queryByTestId("make-settings")).toBeNull();

    fireEvent.click(chip());
    expect(chip().getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "2" } });
    expect(chip().textContent).toBe("4K");
    expect(screen.queryByTestId("gen-quality")).toBeNull();

    pickModel("beta");
    expect(screen.getByTestId("make-limits").textContent).toBe("Level 1K · Quality Low–High · up to 1 source image · prompt up to 1,000 characters");
    expect(chip().textContent).toBe("1K · Low");
    // Beta has one level: no level slider; its quality is the one choice.
    expect(screen.queryByTestId("gen-level")).toBeNull();
    fireEvent.change(screen.getByTestId("gen-quality"), { target: { value: "1" } });
    expect(chip().textContent).toBe("1K · High");
    // Beta has a 1,000-char limit: the box never cuts text, warns over 1,000 and disables Generate.
    const promptBox = screen.getByTestId("prompt-input") as HTMLTextAreaElement;
    expect(promptBox.getAttribute("maxlength")).toBeNull();
    type("b".repeat(1050));
    expect(promptBox.value.length).toBe(1050);
    expect(screen.getByTestId("prompt-limit").textContent).toContain("50");
    expect(screen.getByTestId("prompt-limit").textContent).toContain("1,000");
    expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(true);
    type("");

    // Back to alpha: beta's quality is not carried over, and the price asks for exactly what alpha offers.
    pickModel("alpha");
    expect(chip().textContent).toBe("1K");
    type("a red chair");
    await waitFor(() => expect(price()).toBe("· 1 credit"));
    const last = f.priceAsks().at(-1)!.body as Body;
    expect(last).toMatchObject({ mode: "generate", prompt: "a red chair", model: "alpha", resolution: "1k" });
    expect(last).not.toHaveProperty("quality");
  });

  it("the settings panel closes on Escape and gives focus back to the chip; the form stays open", async () => {
    server();
    await openBar();
    fireEvent.click(chip());
    const slider = screen.getByTestId("gen-level");
    slider.focus();
    fireEvent.keyDown(slider, { key: "Escape" });
    expect(screen.queryByTestId("make-settings")).toBeNull();
    expect(document.activeElement).toBe(chip());
    expect(screen.getByTestId("prompt-bar")).toBeTruthy();
  });
});

describe("make bar: live price", () => {
  it("follows the model, the setting and the count; the count is count × the per-job estimate", async () => {
    const f = server();
    await openBar();
    expect(price()).toBeNull(); // nothing to price without a prompt
    type("a red chair");
    await waitFor(() => expect(price()).toBe("· 1 credit"));
    fireEvent.click(chip());
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "1" } });
    await waitFor(() => expect(price()).toBe("· 2 credits"));
    const asked = f.priceAsks().length;
    setCount(3);
    expect(price()).toBe("· 6 credits");
    expect(f.priceAsks().length).toBe(asked); // the count asks nothing new
    pickModel("beta");
    await waitFor(() => expect(price()).toBe("· 30 credits"));
    expect(f.priceAsks().every((c) => !(c.body as Record<string, unknown>).count)).toBe(true);
  });

  it("one preview in flight: newer asks wait, only the newest is sent, and an older answer never shows (W2, N1)", async () => {
    let release!: () => void;
    const late = new Promise<void>((r) => (release = r));
    let first = true;
    const f = server({
      estimate: (c) => {
        const b = c.body as Body;
        if (!b.preview || !first) return null;
        first = false;
        // The first price (1k) answers only after two newer asks, and with a price that must not show.
        return late.then(() => json({ estimate: estimateOf({ model: "alpha", resolution: "1k", credits: 99 }) }));
      },
    });
    await openBar();
    type("a red chair");
    await waitFor(() => expect(f.priceAsks()).toHaveLength(1));
    fireEvent.click(chip());
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "1" } });
    await act(() => new Promise((r) => setTimeout(r, 10)));
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "2" } });
    await act(() => new Promise((r) => setTimeout(r, 10)));
    // Both newer asks wait for the first: nothing more is sent, and no price shows beside the new choice.
    expect(f.priceAsks()).toHaveLength(1);
    expect(price()).toBe("· …");
    await act(async () => {
      release();
      await late;
    });
    await waitFor(() => expect(price()).toBe("· 3 credits"));
    // Only the newest waiting ask (4k) was sent; 2k never was. Every live price is a preview.
    expect(f.priceAsks().map((c) => (c.body as Body).resolution)).toEqual(["1k", "4k"]);
    expect(f.priceAsks().every((c) => (c.body as Body).preview === true)).toBe(true);
  });

  it("no price beside inputs it did not price: a choice changed while a confirm is open shows pending (N1)", async () => {
    server();
    await openBar();
    type("a red chair");
    await waitFor(() => expect(price()).toBe("· 1 credit"));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.change(within(screen.getByTestId("prompt-bar")).getByTestId("gen-model"), { target: { value: "beta" } });
    expect(chip().textContent).toBe("1K · Low");
    expect(price()).toBe("· …");
  });

  it("an unknown price says so and Generate still goes through the confirm", async () => {
    const f = server({ estimate: (c) => ((c.body as Body).canvas ? null : json({ error: "the provider did not answer", code: "provider_failed" }, 502)) });
    await openBar();
    type("a red chair");
    await waitFor(() => expect(price()).toBe("· price unknown"));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.starts()).toHaveLength(0);
  });
});

describe("make bar: count", () => {
  it("count 3: one confirm with the total, then three jobs, each through its own key", async () => {
    const f = server();
    await openBar();
    type("a red chair");
    setCount(3);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const confirm = await screen.findByTestId("estimate-confirm");
    expect(screen.getAllByTestId("estimate-confirm")).toHaveLength(1);
    expect(f.confirmAsks()).toHaveLength(3);
    expect(confirm.textContent).toContain("3 × 1 credit = 3 credits");
    expect(screen.getByTestId("estimate-run").textContent).toContain("Run 3 · 3 credits");
    expect(f.starts()).toHaveLength(0);

    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("3 started"));
    const keys = f.starts().map((c) => (c.body as { approved: { key: string } }).approved.key);
    const asked = f.confirmAsks().map((_, i) => i);
    expect(keys).toHaveLength(asked.length);
    expect(new Set(keys).size).toBe(3);
    expect(f.starts().every((c) => (c.body as { maxCredits: number }).maxCredits === 1)).toBe(true);
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
  });

  it("a count change drops an open count-1 confirm; Generate then opens one confirm for the new count", async () => {
    const f = server();
    await openBar();
    type("a red chair");
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    setCount(3);
    await waitFor(() => expect(screen.queryByTestId("estimate-confirm")).toBeNull());
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(screen.getAllByTestId("estimate-confirm")).toHaveLength(1);
    expect(screen.getByTestId("estimate-run").textContent).toContain("Run 3");
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    expect(f.starts()).toHaveLength(0);
  });

  it("Cancel on the count confirm starts nothing and returns focus to the prompt", async () => {
    const f = server();
    await openBar();
    type("a red chair");
    setCount(2);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("prompt-input"));
    expect(f.starts()).toHaveLength(0);
  });

  it("refused at four open jobs: what started is counted and the rest are not sent, in words", async () => {
    const f = server({ start: (n) => (n === 2 ? json({ error: "4 generations are already running; start this one when one finishes" }, 429) : null) });
    await openBar();
    type("a red chair");
    setCount(3);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-run"));
    const msg = await screen.findByTestId("make-message");
    await waitFor(() => expect(msg.textContent).toBe("1 started; 2 not started. 4 generations are already running; start this one when one finishes"));
    expect(msg.getAttribute("role")).toBe("alert");
    expect(f.starts()).toHaveLength(2);
  });

  it("over the daily cap: the confirm says why and offers no Run", async () => {
    const f = server({ spent: 18 });
    await openBar();
    type("a red chair");
    setCount(3);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    const confirm = await screen.findByTestId("estimate-confirm");
    expect(confirm.textContent).toContain("3 pictures cost 3 credits; 2 are left today.");
    expect((screen.getByTestId("estimate-run") as HTMLButtonElement).disabled).toBe(true);
    expect(f.starts()).toHaveLength(0);
  });

  it("the cap read at Run refuses when today's spend moved since the estimate; nothing starts", async () => {
    const f = server({ cap: { spentToday: 19, dailyCap: 20 } });
    await openBar();
    type("a red chair");
    setCount(2);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("2 pictures cost 2 credits; 1 is left today."));
    expect(f.starts()).toHaveLength(0);
  });

  it("a model that refuses the setting shows the server's words", async () => {
    server({ estimate: (c) => ((c.body as Body).canvas ? json({ error: "this model does not offer 8k", code: "bad_choice" }, 400) : null) });
    await openBar();
    type("a red chair");
    setCount(2);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toContain("8k"));
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
  });
});

describe("make bar: kinds", () => {
  it("with only image rows, Video is off with a 'not yet' hint", async () => {
    server();
    await openBar();
    const video = screen.getByTestId("make-kind-video");
    expect(screen.getByTestId("make-kind-image").getAttribute("aria-checked")).toBe("true");
    expect(video.getAttribute("aria-disabled")).toBe("true");
    expect(video.getAttribute("title")).toBe("Video: not yet");
  });

  it("a catalog with a video row still has no video path: Video stays off and no video model is offered", async () => {
    const withVideo: GenOptions = { ...CATALOG, models: [...CATALOG.models, { ...CATALOG.models[0]!, id: "vid", label: "Vid", kind: "video" }] };
    mockFetch({ "GET /api/generate/options": () => json({ options: withVideo }) });
    await openBar();
    const video = screen.getByTestId("make-kind-video");
    expect(video.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(video);
    expect(video.getAttribute("aria-checked")).toBe("false");
    expect(screen.getByTestId("make-kind-image").getAttribute("aria-checked")).toBe("true");
    expect([...(screen.getByTestId("gen-model") as HTMLSelectElement).options].map((o) => o.value)).not.toContain("vid");
  });
});

describe("make bar: remix and keyboard", () => {
  it("Remix with a selection is unchanged: one remix estimate with the sources, whatever the count", async () => {
    const f = server();
    await openBar({ nodes: [node("img")], selectedNodeIds: ["img"] });
    type("make it blue");
    setCount(3);
    fireEvent.click(screen.getByTestId("remix-button"));
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks()).toHaveLength(1);
    expect(f.confirmAsks()[0]!.body).toMatchObject({ mode: "remix", sources: [{ itemId: "item-img", part: null }] });
    expect(screen.getByTestId("estimate-run").textContent).not.toContain("Run 3");
  });

  it("Enter submits Generate with the count; Escape closes the form and focus returns to its toggle", async () => {
    const f = server();
    await openBar();
    type("a red chair");
    setCount(2);
    fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks()).toHaveLength(2);
    fireEvent.click(screen.getByTestId("estimate-cancel"));
    const input = screen.getByTestId("prompt-input");
    input.focus();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("agent-image-toggle"));
  });
});

// ---- fix batch 1

const run = () => fireEvent.click(screen.getByTestId("estimate-run"));
async function openCount(n: number, props: Parameters<typeof renderLayer>[0] = {}) {
  await openBar(props);
  type("a red chair");
  setCount(n);
  fireEvent.click(screen.getByTestId("prompt-generate"));
  return screen.findByTestId("estimate-confirm");
}
const lost = () => Promise.reject(new TypeError("network down"));

describe("fix batch 1, B1: one hold for both count paths", () => {
  it("batch: a lost start and a lost key read count as unknown, stop the rest and hold every paid ask until 'I checked'", async () => {
    const f = server({ start: (n) => (n === 2 ? lost() : null), get: (c) => (c.url.includes("/a_") ? lost() : null) });
    await openCount(3);
    run();
    const pill = await screen.findByTestId("make-batch-status");
    await waitFor(() => expect(pill.getAttribute("data-held")).toBe("true"));
    expect(pill.textContent).toContain("1 started; 1 unknown; 1 not sent.");
    expect(pill.textContent).toMatch(/may have started/i);
    expect(pill.textContent).toMatch(/check the canvas/i);
    expect(screen.queryByTestId("make-batch-dismiss")).toBeNull();
    // The third card was never sent.
    expect(f.starts()).toHaveLength(2);
    // No paid ask while held: Generate is off, and a click or Enter asks nothing.
    const asks = f.confirmAsks().length;
    const gen = screen.getByTestId("prompt-generate") as HTMLButtonElement;
    expect(gen.disabled).toBe(true);
    fireEvent.click(gen);
    fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    setCount(1);
    fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(f.confirmAsks()).toHaveLength(asks);
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();

    fireEvent.click(screen.getByTestId("make-batch-held-clear"));
    await waitFor(() => expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.starts()).toHaveLength(2);
  });

  it("a held count-1 start blocks new estimates, then lets the same approval retry", async () => {
    let unused = false;
    const f = server({
      start: (n) => n === 1 ? lost() : null,
      get: (c) => c.url.includes("/a_") ? (unused ? json({ key: { status: "unused" } }) : lost()) : null,
    });
    await openBar();
    type("a red chair");
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    run();
    const status = await screen.findByTestId("generation-status");
    await waitFor(() => expect(status.getAttribute("data-phase")).toBe("held"));
    const asks = f.confirmAsks().length;
    setCount(3);
    const gen = screen.getByTestId("prompt-generate") as HTMLButtonElement;
    expect(gen.disabled).toBe(true);
    fireEvent.click(gen);
    fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(f.confirmAsks()).toHaveLength(asks);
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    expect(f.starts()).toHaveLength(1);

    expect(screen.queryByTestId("generation-held-clear")).toBeNull();
    unused = true;
    fireEvent.click(await screen.findByTestId("generation-retry"));
    await waitFor(() => expect(f.starts()).toHaveLength(2));
    expect(f.starts()[1]!.body).toEqual(f.starts()[0]!.body);
    expect(f.confirmAsks()).toHaveLength(asks);
  });
});

describe("fix batch 1, B2: a charge above the quote shows for batch jobs", () => {
  it("audit 12: the batch names saved results whose placement was refused", async () => {
    const reason = "made, not placed: the placeholder is gone";
    server({ get: (c) => {
      const id = c.url.split("/").pop()!.split("?")[0]!;
      if (!id.startsWith("g_")) return null;
      return json({ job: jobOf({ id, status: "success", provider: "higgsfield", canvasId: "main", landing: { placed: false, reason } }) });
    } });
    await openCount(2);
    run();
    const pill = await screen.findByTestId("make-batch-status");
    await waitFor(() => expect(pill.textContent).toContain(`2 saved to the library (${reason})`));
    expect(within(pill).getAllByRole("link", { name: "Open item" })).toHaveLength(2);
  });

  it("success and failure, after N started, and still after the bar is closed and opened again", async () => {
    server({
      get: (c) => {
        const id = c.url.split("/").pop()!.split("?")[0]!;
        if (!id.startsWith("g_")) return null;
        const n = parseInt(id.slice(2), 16);
        const over = n === 1 ? { status: "success" as const, landing: { placed: true, reason: null } } : { status: "failure" as const, errorCode: null };
        return json({ job: jobOf({ id, approvalKey: hex("a_", n), canvasId: "main", credits: 1, chargedCredits: 9, ...over }) });
      },
    });
    await openCount(2);
    run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("2 started"));
    await waitFor(() => expect(screen.getAllByTestId("generation-charged")).toHaveLength(2));
    for (const n of screen.getAllByTestId("generation-charged")) expect(n.textContent).toBe("Charged 9 credits (estimate 1)");
    expect(screen.getByTestId("make-batch-status").textContent).toContain("1 failed");
    expect(screen.getByTestId("make-batch-status").textContent).toContain("1 ready on the canvas");

    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    expect(screen.getAllByTestId("generation-charged")).toHaveLength(2);
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await screen.findByTestId("prompt-bar");
    expect(screen.getAllByTestId("generation-charged")).toHaveLength(2);
    expect(screen.getByTestId("make-batch-status").textContent).toContain("1 failed");
  });
});

describe("fix batch 1, W3: the batch confirm tells the truth about each quote", () => {
  it("quotes of 2, 3 and 2 credits: each line and the true sum, no 'N ×'", async () => {
    const credits = [2, 3, 2];
    let i = 0;
    server({
      estimate: (c) =>
        (c.body as Body).preview
          ? null
          : json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: credits[i]!, spentToday: 0, dailyCap: 20, approvalKey: hex("a_", 100 + i++) }) }),
    });
    const confirm = await openCount(3);
    expect(screen.getAllByTestId("estimate-line").map((l) => l.textContent)).toEqual(["1. mock · Alpha · 1K2 credits", "2. mock · Alpha · 1K3 credits", "3. mock · Alpha · 1K2 credits"]);
    expect(screen.getByTestId("estimate-credits").textContent).toBe("Total 7 credits");
    expect(confirm.textContent).not.toContain("×");
    expect(screen.getByTestId("estimate-run").textContent).toContain("Run 3 · 7 credits");
  });

  it("a repeated approval key is refused before any confirm", async () => {
    const f = server({
      estimate: (c) => ((c.body as Body).preview ? null : json({ estimate: estimateOf({ model: "alpha", aspect: "16:9", credits: 1, approvalKey: hex("a_", 7) }) })),
    });
    await openBar();
    type("a red chair");
    setCount(2);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("The server sent the same approval key twice; nothing started."));
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    expect(f.starts()).toHaveLength(0);
  });
});

describe("fix batch 1, W4: one model, one price, with an image selected", () => {
  const GAMMA = { ...CATALOG.models[0]!, id: "gamma", label: "Gamma", modes: ["generate" as const], maxSources: 0, slots: slots(0), limits: { promptMax: 4000, sourcesMax: 0, sideMin: 256, sideMax: 4096 } };
  it("a generate-only pick stays on screen and is what Generate prices and runs; Remix says it uses another model", async () => {
    const f = server();
    CATALOG.models.push(GAMMA);
    try {
      localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "gamma", resolution: "2k", quality: null }));
      await openBar({ nodes: [node("img")], selectedNodeIds: ["img"] });
      pickModel("gamma");
      expect((screen.getByTestId("gen-model") as HTMLSelectElement).value).toBe("gamma");
      expect(screen.getByTestId("make-remix-model").textContent).toBe("Gamma cannot remix: Remix uses Alpha.");
      type("make it blue");
      await waitFor(() => expect(price()).not.toBe("· …"));
      expect((f.priceAsks().at(-1)!.body as Body).model).toBe("gamma");
      fireEvent.click(screen.getByTestId("prompt-generate"));
      await screen.findByTestId("estimate-confirm");
      expect(f.confirmAsks().at(-1)!.body).toMatchObject({ mode: "generate", model: "gamma" });
      fireEvent.click(screen.getByTestId("estimate-cancel"));
      fireEvent.click(screen.getByTestId("remix-button"));
      await waitFor(() => expect(f.confirmAsks().at(-1)!.body).toMatchObject({ mode: "remix", model: "alpha" }));
    } finally {
      CATALOG.models.pop();
    }
  });
});

describe("fix batch 1, W5: a finished count-1 job clears only its own draft", () => {
  it("a newer prompt and an open count-3 confirm survive the older job finishing", async () => {
    let finish = false;
    const f = server({
      get: (c) => {
        const id = c.url.split("/").pop()!.split("?")[0]!;
        if (!id.startsWith("g_")) return null;
        return json({ job: jobOf({ id, approvalKey: hex("a_", parseInt(id.slice(2), 16)), canvasId: "main", credits: 1, status: finish ? "success" : "in_progress" }) });
      },
    });
    await openBar();
    type("a red chair");
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    run();
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
    type("a blue chair");
    setCount(3);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    finish = true;
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("done"), { timeout: 5000 });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect((screen.getByTestId("prompt-input") as HTMLTextAreaElement).value).toBe("a blue chair");
    expect(screen.getByTestId("estimate-run").textContent).toContain("Run 3");
    expect(f.starts()).toHaveLength(1);
  });
});

describe("fix batch 1, W6: the batch sends exactly what was approved", () => {
  it("non-default settings: each card's approved tuple, maxCredits and its own issued key, once each", async () => {
    const f = server({ dailyCap: 200 });
    await openBar();
    pickModel("beta");
    fireEvent.click(chip());
    fireEvent.change(screen.getByTestId("gen-quality"), { target: { value: "1" } });
    type("a red chair");
    setCount(3);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-credits").textContent).toBe("3 × 50 credits = 150 credits");
    // Each confirm ask carries the choice; no preview minted a key.
    expect(f.confirmAsks().map((c) => c.body)).toEqual(Array(3).fill(expect.objectContaining({ model: "beta", quality: "high" })));
    expect(f.issued.size).toBe(3);
    run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("3 started"));
    // Each start: the priced choice, maxCredits = the quote, the full approved tuple and its own issued key, once.
    const bodies = f.starts().map((c) => c.body as { model: string; resolution: string; quality: string; maxCredits: number; approved: Approved });
    for (const b of bodies)
      expect(b).toMatchObject({ model: "beta", resolution: "1k", quality: "high", maxCredits: 50, approved: { provider: "mock", model: "beta", resolution: "1k", quality: "high", aspect: "16:9", credits: 50 } });
    expect(new Set(bodies.map((b) => b.approved.key))).toEqual(new Set(f.issued.keys()));
    expect(f.used.size).toBe(3);
  });

  it("the fake start refuses a body whose maxCredits or choice differs from the issued quote", async () => {
    const f = server();
    await openCount(2);
    const key = [...f.issued.keys()][0]!;
    const good = { mode: "generate", prompt: "a red chair", sources: [], model: "alpha", resolution: "1k", provider: "mock", maxCredits: 1, approved: { provider: "mock", model: "alpha", resolution: "1k", quality: null, aspect: "16:9", sourceCount: 0, credits: 1, key } };
    const post = (b: unknown) => fetch("/api/generate", { method: "POST", body: JSON.stringify(b) }).then((r) => r.status);
    expect(await post({ ...good, maxCredits: 5 })).toBe(409);
    expect(await post({ ...good, resolution: "2k" })).toBe(409);
    expect(await post({ ...good, model: "beta" })).toBe(409);
    expect(await post(good)).toBe(202);
    expect(await post(good)).toBe(409);
  });

  it("a double click on Run and Enter in the field send three starts, one per issued key", async () => {
    const f = server();
    await openCount(3);
    run();
    run();
    fireEvent.keyDown(screen.getByTestId("prompt-input"), { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("3 started"));
    const sent = f.starts().map((c) => (c.body as { approved: Approved }).approved.key);
    expect(sent).toHaveLength(3);
    expect(new Set(sent)).toEqual(new Set(f.issued.keys()));
    expect(f.used.size).toBe(3);
    for (const c of f.starts()) {
      const b = c.body as { maxCredits: number; model: string; approved: Approved };
      expect(b).toMatchObject({ model: "alpha", maxCredits: 1, approved: { provider: "mock", model: "alpha", resolution: "1k", quality: null, aspect: "16:9", credits: 1 } });
    }
    expect(f.confirmAsks()).toHaveLength(3);
  });

  it("a changed price after a partial start: what started is counted, the rest are not sent, in words", async () => {
    const f = server({ start: (n) => (n === 2 ? json({ error: "the estimate changed", code: "estimate_changed" }, 409) : null) });
    await openCount(3);
    run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("1 started; 2 not started. The price changed; estimate again."));
    expect(f.starts()).toHaveLength(2);
    expect(screen.queryByTestId("make-batch-held-clear")).toBeNull();
  });
});

describe("fix batch 1, N2: Escape on the open chip", () => {
  it("closes the settings panel and keeps the form open", async () => {
    server();
    await openBar();
    fireEvent.click(chip());
    chip().focus();
    fireEvent.keyDown(chip(), { key: "Escape" });
    expect(screen.queryByTestId("make-settings")).toBeNull();
    expect(screen.getByTestId("prompt-bar")).toBeTruthy();
    expect(document.activeElement).toBe(chip());
  });
});

// ---- fix batch 2

const pillText = () => screen.getByTestId("make-batch-status").textContent ?? "";

/** Key reads (GET /api/generate/a_…) fail while `down.reads`; then `a_1` answers with job g_1, charged 9 on a 1-credit quote. */
function lostThenFound(down: { reads: boolean }, job1: Partial<GenJob> = { status: "success", chargedCredits: 9, landing: { placed: true, reason: null } }) {
  return (c: Call) => {
    const id = c.url.split("/").pop()!.split("?")[0]!;
    const j1 = () => jobOf({ id: hex("g_", 1), approvalKey: hex("a_", 1), canvasId: "main", credits: 1, ...job1 });
    if (id.startsWith("a_")) return down.reads ? lost() : id === hex("a_", 1) ? json({ key: { status: "job", job: j1() } }) : null;
    return id === hex("g_", 1) ? json({ job: j1() }) : null;
  };
}

describe("fix batch 2, NB2: each sent key keeps its own watcher", () => {
  it("an unconfirmed key acknowledged, then a second batch: when reads recover, batch 1's job and its above-quote charge show", async () => {
    const down = { reads: true };
    const f = server({ start: (n) => (n === 1 ? lost() : null), get: lostThenFound(down) });
    await openCount(2);
    run();
    const pill = await screen.findByTestId("make-batch-status");
    await waitFor(() => expect(pill.getAttribute("data-held")).toBe("true"));
    expect(pillText()).toContain("0 started; 1 unknown; 1 not sent.");
    fireEvent.click(screen.getByTestId("make-batch-held-clear"));

    // Batch 2 while batch 1's key still cannot be read.
    await waitFor(() => expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("2 started"));
    expect(f.starts()).toHaveLength(3);
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(screen.queryByTestId("generation-charged")).toBeNull();

    down.reads = false;
    await waitFor(() => expect(screen.getByTestId("generation-charged").textContent).toBe("Charged 9 credits (estimate 1)"), { timeout: 3000 });
    await waitFor(() => expect(pillText()).toContain("3 ready on the canvas"));
  });
});

describe("fix batch 2, NW3: the pill tells the truth per key", () => {
  it("a lost start read back as unused says 'did not start', not 'Starting…', under the hold", async () => {
    const down = { reads: true };
    server({ start: (n) => (n === 1 ? lost() : null), get: (c) => (c.url.includes("/a_") && down.reads ? lost() : null) });
    await openCount(2);
    run();
    const pill = await screen.findByTestId("make-batch-status");
    await waitFor(() => expect(pill.getAttribute("data-held")).toBe("true"));
    expect(pillText()).toContain("1 unknown");
    down.reads = false;
    await waitFor(() => expect(pillText()).toContain("1 did not start"));
    expect(screen.getByTestId("make-batch-live").textContent).toBe("Now: 1 did not start");
    expect(pill.textContent).not.toContain("Starting");
    // Reconciled first, the hold still waits for the owner.
    expect(pill.getAttribute("data-held")).toBe("true");
    fireEvent.click(screen.getByTestId("make-batch-held-clear"));
    await waitFor(() => expect(screen.getByTestId("make-batch-live").textContent).toBe("1 did not start"));
  });

  it("a job whose polls keep failing reads as unknown, not generating", async () => {
    server({ get: (c) => (c.url.includes("/g_") ? lost() : null) });
    await openCount(2);
    run();
    await waitFor(() => expect(screen.getByTestId("make-message").textContent).toBe("2 started"));
    await waitFor(() => expect(pillText()).toContain("2 unknown"), { timeout: 3000 });
    expect(screen.getByTestId("make-batch-status").textContent).not.toContain("generating");
  });

  it("a key that resolves while the hold shows updates the live line beside the hold text; the hold stays", async () => {
    const down = { reads: true };
    server({ start: (n) => (n === 1 ? lost() : null), get: lostThenFound(down) });
    await openCount(2);
    run();
    const pill = await screen.findByTestId("make-batch-status");
    await waitFor(() => expect(pill.getAttribute("data-held")).toBe("true"));
    down.reads = false;
    await waitFor(() => expect(pillText()).toContain("1 ready on the canvas"), { timeout: 3000 });
    expect(screen.getByTestId("make-batch-live").textContent).toBe("Now: 1 ready on the canvas");
    expect(screen.getByTestId("make-batch-held-text").textContent).toMatch(/may have started/i);
    expect(screen.getByTestId("generation-charged").textContent).toBe("Charged 9 credits (estimate 1)");
    expect(pill.getAttribute("data-held")).toBe("true");
    expect((screen.getByTestId("prompt-generate") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("fix batch 2, NW2: allowance over every quote", () => {
  it("three quotes with the same choice and price, the last not allowed: Run is off and the reason shows", async () => {
    let i = 0;
    const f = server({
      estimate: (c) => {
        if ((c.body as Body).preview) return null;
        const n = i++;
        return json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: 1, spentToday: 0, dailyCap: 20, approvalKey: hex("a_", 200 + n), ...(n === 2 ? { allowed: false, reason: "Today's cap is reached." } : {}) }) });
      },
    });
    await openCount(3);
    expect(screen.getByTestId("estimate-credits").textContent).toBe("3 × 1 credit = 3 credits");
    expect((screen.getByTestId("estimate-run") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("estimate-reason").textContent).toBe("Today's cap is reached.");
    run();
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(f.starts()).toHaveLength(0);
  });
});

describe("fix batch 2, NW1: one preview coordinator per canvas", () => {
  it("closing and opening the bar during a slow preview sends no second preview beside it", async () => {
    let release!: () => void;
    const late = new Promise<void>((r) => (release = r));
    let open = 0;
    let most = 0;
    const f = server({
      estimate: (c) => {
        if (!(c.body as Body).preview) return null;
        most = Math.max(most, ++open);
        const wait = f.priceAsks().length === 1 ? late : Promise.resolve();
        return wait.then(() => (open--, json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: 1 }) })));
      },
    });
    await openBar();
    type("a red chair");
    await waitFor(() => expect(f.priceAsks()).toHaveLength(1));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await waitFor(() => expect(screen.queryByTestId("prompt-bar")).toBeNull());
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await screen.findByTestId("prompt-bar");
    type("a blue chair");
    await act(() => new Promise((r) => setTimeout(r, 30)));
    expect(f.priceAsks()).toHaveLength(1);
    await act(async () => {
      release();
      await late;
    });
    await waitFor(() => expect(f.priceAsks()).toHaveLength(2));
    expect((f.priceAsks()[1]!.body as { prompt: string }).prompt).toBe("a blue chair");
    await waitFor(() => expect(price()).toBe("· 1 credit"));
    expect(most).toBe(1);
  });

  it("A in flight, B waiting, C typed before A answers: B is never sent", async () => {
    livePriceTiming.delayMs = 50;
    let release!: () => void;
    const late = new Promise<void>((r) => (release = r));
    const f = server({
      estimate: (c) =>
        (c.body as Body).preview && f.priceAsks().length === 1 ? late.then(() => json({ estimate: estimateOf({ model: "alpha", resolution: "1k", aspect: "16:9", credits: 1 }) })) : null,
    });
    await openBar();
    type("A");
    await waitFor(() => expect(f.priceAsks()).toHaveLength(1));
    type("B");
    await act(() => new Promise((r) => setTimeout(r, 90)));
    type("C");
    await act(async () => {
      release();
      await late;
    });
    await act(() => new Promise((r) => setTimeout(r, 120)));
    expect(f.priceAsks().map((c) => (c.body as { prompt: string }).prompt)).toEqual(["A", "C"]);
  });
});

describe("fix batch 2, NN1: no empty status wrapper", () => {
  it("renders no status slot until a pill has something to show", async () => {
    server();
    await openBar();
    expect(screen.queryByTestId("make-status-slot")).toBeNull();
    type("a red chair");
    setCount(2);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    run();
    await screen.findByTestId("make-status-slot");
  });
});
