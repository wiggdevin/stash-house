/**
 * W2-3 fix batch 1 (Sol review): a recipe belongs to one picture and one run. A slow read cannot reopen a dismissed bar
 * (B1); another selection, a deleted picture or a peer's replace ends the recipe (B2); only the recipe's own run ends it
 * (B3); a frame recipe runs once (B4); the size asks the record's aspect at the level priced (B5); a source the server's
 * source check refuses, or that cannot be checked, is left out and named (B6). Every HTTP call is mocked; starts go to a
 * fake server and the started body is compared with the estimated one.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { addLayer, createCanvasDoc, createFrame, LOCAL, setLocked } from "@stash/doc";
import type { CanvasItemNode, GenerationProvenance, GenEstimate, GenInputSlot, GenOptions, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { livePriceTiming } from "@/agent-ui/makeBar";
import { RecipeMenu, requestRecipe } from "@/agent-ui/RecipeMenu";
import type { RecipeAction, RecipeAnchor } from "@/agent-ui/recipe";
import { __resetRunAll } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { estimateOf, jobOf, json, mockFetch, type Call } from "./helpers";
import { node } from "./layer";

const slots = (sources: number): GenInputSlot[] => [
  { id: "prompt", label: "Prompt", max: 1, requiredIn: ["generate", "remix"] },
  { id: "sources", label: "Source images", max: sources, requiredIn: ["remix"] },
];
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

const SRC = "u_00000000000000000000000000000a01";
const SRC2 = "u_00000000000000000000000000000a02";
const RESULT = "u_00000000000000000000000000000b01";
const OTHER = "u_00000000000000000000000000000c01";
const hex = (p: string, n: number) => `${p}${n.toString(16).padStart(32, "0")}`;
const record = (over: Partial<GenerationProvenance> = {}): GenerationProvenance => ({
  jobId: "g_00000000000000000000000000000001",
  mode: "remix",
  provider: "mock",
  model: "alpha",
  prompt: "a red chair in fog",
  sourceItemIds: [SRC],
  sources: [{ itemId: SRC, part: null }],
  resolution: "2k",
  aspect: "1:1",
  ...over,
});
const genRecord = (over: Partial<GenerationProvenance> = {}) => record({ mode: "generate", sources: [], sourceItemIds: [], ...over });
const itemWith = (gen: GenerationProvenance | undefined, id = RESULT, title = "Fog chair"): StashItem =>
  ({ ...FIXTURES.image, id, title, provenance: { ...FIXTURES.image.provenance, generation: gen } }) as StashItem;

type Body = Record<string, unknown> & { mode: string; prompt: string; sources: { itemId: string; part: string | null }[]; canvas?: Record<string, unknown>; preview?: boolean; width?: number; height?: number };

interface ServerOpts {
  items?: Record<string, StashItem>;
  /** Item ids whose GET answers 500. */
  itemError?: Set<string>;
  /** Source ids the source check refuses as not an image (422 source_not_image). */
  notImage?: Set<string>;
  /** Source ids whose check fails (500). */
  checkError?: Set<string>;
  /** A source check waits on this before it answers. */
  checkGate?: Promise<void>;
  /** The options call fails this many times first. */
  optionsFail?: number;
}

/** A fake server: catalog, items, estimates (frame details for a frame target), and starts that succeed at once. */
function server(o: ServerOpts = {}) {
  const items = o.items ?? {};
  let keys = 0;
  let starts = 0;
  let optionsFail = o.optionsFail ?? 0;
  const f = mockFetch({
    "GET /api/generate/options": () => (optionsFail-- > 0 ? json({ error: "down" }, 503) : json({ options: CATALOG, cap: { spentToday: 0, dailyCap: 20 } })),
    "GET /api/items/*": (c) => {
      const id = decodeURIComponent(c.url.split("?")[0]!.split("/").pop()!);
      if (o.itemError?.has(id)) return json({ error: "boom" }, 500);
      return items[id] ? json({ item: items[id] }) : json({ error: "not found" }, 404);
    },
    "POST /api/generate/estimate": async (c) => {
      const b = c.body as Body;
      if (b.prompt === "source check" && o.checkGate) await o.checkGate;
      for (const s of b.sources) {
        if (o.checkError?.has(s.itemId)) return json({ error: "boom" }, 500);
        if (!items[s.itemId]) return json({ error: `source ${s.itemId} not found`, code: "source_not_found" }, 404);
        if (o.notImage?.has(s.part ?? s.itemId)) return json({ error: `source ${s.itemId} has no image`, code: "source_not_image" }, 422);
      }
      const w = typeof b.width === "number" ? b.width : 1024;
      const h = typeof b.height === "number" ? b.height : 1024;
      const frameId = b.canvas?.frameId as string | undefined;
      const est: GenEstimate = estimateOf({
        model: (b.model as string) ?? "alpha",
        resolution: (b.resolution as string) ?? "1k",
        quality: (b.quality as string) ?? null,
        aspect: w === h ? "1:1" : Math.abs(w / h - 16 / 9) < 0.01 ? "16:9" : `${w}:${h}`,
        width: w,
        height: h,
        credits: 1,
        spentToday: 0,
        dailyCap: 20,
        ...(frameId ? { frame: { id: frameId, width: 1080, height: 1350, crop: true, smaller: false, name: "Spring ad" } } : {}),
        ...(b.preview ? {} : { approvalKey: hex("a_", ++keys) }),
      });
      return json({ estimate: est });
    },
    "POST /api/generate": (c) => {
      const n = ++starts;
      const key = (c.body as { approved: { key: string } }).approved.key;
      return json({ job: jobOf({ id: hex("g_", n), approvalKey: key, canvasId: "main", credits: 1, status: "success" }) }, 202);
    },
    "GET /api/generate/*": (c) => {
      const id = c.url.split("?")[0]!.split("/").pop()!;
      return json({ job: jobOf({ id, canvasId: "main", credits: 1, status: "success" }) });
    },
  });
  const estimates = () => f.find("POST", "/api/generate/estimate").filter((c) => (c.body as Body).prompt !== "source check");
  const confirmAsks = () => estimates().filter((c) => !(c.body as Body).preview);
  const priceAsks = () => estimates().filter((c) => (c.body as Body).preview);
  const starts_ = () => f.find("POST", "/api/generate");
  return { ...f, confirmAsks, priceAsks, starts: starts_ };
}

/** The started body less what a start adds to the estimate it runs (the priced choice tuple and the cap). */
function startedRequest(c: Call): Record<string, unknown> {
  const { approved: _a, maxCredits: _m, provider: _p, ...rest } = c.body as Record<string, unknown>;
  return rest;
}
function estimatedRequest(c: Call): Record<string, unknown> {
  const { replaces: _r, preview: _p, ...rest } = c.body as Record<string, unknown>;
  return rest;
}

type LayerProps = ComponentProps<typeof CanvasAgentLayer>;
function mount(props: Partial<LayerProps>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let cur: LayerProps = { canvasId: "main", doc: createCanvasDoc(), selectedNodeIds: [], nodes: [], viewport: { x: 640, y: 400, zoom: 1 }, ...props };
  const ui = () => (
    <QueryClientProvider client={client}>
      <CanvasAgentLayer {...cur} />
    </QueryClientProvider>
  );
  const r = render(ui());
  return {
    ...r,
    update: (p: Partial<LayerProps>) => {
      cur = { ...cur, ...p };
      r.rerender(ui());
    },
  };
}

const card = (over: Partial<CanvasItemNode> = {}) => node("n1", { itemId: RESULT, left: 100, top: 50, cache: { title: "Fog chair", cover: "/media/x.png", width: 400, height: 400 }, ...over });
const anchor: RecipeAnchor = { nodeId: "n1", itemId: RESULT, part: null, frameId: null, title: "Fog chair" };

const input = () => screen.getByTestId("prompt-input") as HTMLTextAreaElement;
const count = () => (screen.getByTestId("make-count") as HTMLSelectElement).value;
const phase = () => screen.queryByTestId("generation-status")?.getAttribute("data-phase") ?? null;

/** A free card's recipe, applied, with the bar's catalog loaded. */
async function free(action: RecipeAction, gen: GenerationProvenance | undefined, o: ServerOpts = {}) {
  const item = itemWith(gen);
  const f = server({ ...o, items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC, "Source one"), [SRC2]: itemWith(undefined, SRC2, "Source two"), ...o.items } });
  const m = mount({ nodes: [card()], selectedNodeIds: ["n1"] });
  act(() => requestRecipe({ canvasId: "main", action, anchor, item }));
  await screen.findByTestId("make-recipe");
  await screen.findByTestId("gen-model");
  return { f, m, item };
}

function frameDoc() {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
  const layerId = addLayer(doc, { frameId, width: 400, height: 300, itemId: RESULT, itemKind: "image", part: null, media: { root: "store", path: "gen/x.png" }, mediaKind: "image" }, LOCAL);
  return { doc, frameId, layerId };
}
async function inFrame(action: RecipeAction, gen: GenerationProvenance) {
  const { doc, frameId, layerId } = frameDoc();
  const item = itemWith(gen);
  const f = server({ items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC) } });
  const m = mount({ doc, nodes: [], selectedNodeIds: [layerId] });
  act(() => requestRecipe({ canvasId: "main", action, anchor: { nodeId: layerId, itemId: RESULT, part: null, frameId, title: "Fog chair" }, item }));
  await screen.findByTestId("make-recipe");
  await screen.findByTestId("gen-model");
  return { f, m, doc, frameId, layerId };
}

/** Generate, then Run in the confirm; waits until the started run is seen. */
async function generateAndRun(f: ReturnType<typeof server>, runs = 1) {
  fireEvent.click(screen.getByTestId("prompt-generate"));
  await screen.findByTestId("estimate-confirm");
  fireEvent.click(screen.getByTestId("estimate-run"));
  await waitFor(() => expect(f.starts()).toHaveLength(runs));
}

beforeEach(() => {
  __resetAgentStores();
  sessionStorage.clear();
  __resetRunAll();
  resetGenOptionsCache();
  localStorage.clear();
  livePriceTiming.delayMs = 1;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  livePriceTiming.delayMs = 400;
});

describe("B1: a read still running when the picture is no longer selected is dropped", () => {
  it("a slow source check, then another selection: the bar does not open and no choice is stored", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const item = itemWith(record());
    server({ items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC) }, checkGate: gate });
    const m = mount({ nodes: [card(), node("n2", { itemId: OTHER })], selectedNodeIds: ["n1"] });
    act(() => requestRecipe({ canvasId: "main", action: "rerun", anchor, item }));
    m.update({ selectedNodeIds: ["n2"] });
    await act(async () => {
      open();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(screen.queryByTestId("make-recipe")).toBeNull();
    expect(screen.queryByTestId("prompt-bar")).toBeNull();
    expect(localStorage.getItem("stash.gen.choice")).toBeNull();
  });
  it("a slow read and an unmount: nothing applies after", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const item = itemWith(record());
    server({ items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC) }, checkGate: gate });
    const m = mount({ nodes: [card()], selectedNodeIds: ["n1"] });
    act(() => requestRecipe({ canvasId: "main", action: "rerun", anchor, item }));
    m.unmount();
    await act(async () => {
      open();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(localStorage.getItem("stash.gen.choice")).toBeNull();
  });
});

describe("B2: the recipe ends when its picture is no longer the one selected", () => {
  it("another selection while the confirm is open: the recipe and its estimate go", async () => {
    const { m } = await free("rerun", record());
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    m.update({ selectedNodeIds: [] });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
  });
  it("a peer replaces the card's image under the same node id: the recipe ends", async () => {
    const { m } = await free("rerun", record());
    m.update({ nodes: [card({ itemId: OTHER })] });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
  });
  it("the card is deleted (or undone away): the recipe ends", async () => {
    const { m } = await free("variations", genRecord());
    m.update({ nodes: [], selectedNodeIds: [] });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    expect(count()).toBe("1");
  });
  it("a peer replaces a frame layer's image under the same id (a doc update, no new props): the recipe ends", async () => {
    const { doc, layerId } = await inFrame("rerun", record());
    act(() => {
      doc.transact(() => (doc.getMap("artboards").get(layerId) as Y.Map<unknown>).set("itemId", OTHER));
    });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
  });
  it("after the recipe's run started, a selection change leaves the run alone", async () => {
    const { f, m } = await free("rerun", record());
    await generateAndRun(f);
    m.update({ selectedNodeIds: [] });
    await waitFor(() => expect(phase()).toBe("done"));
    expect(f.starts()).toHaveLength(1);
  });
});

describe("B3: only the recipe's own run ends it", () => {
  it("a finished count-1 run, then Variations: the Variations recipe ends when its own batch starts", async () => {
    const { f, item } = await free("rerun", record());
    await generateAndRun(f);
    await waitFor(() => expect(phase()).toBe("done"));
    // The run's start ends the Re-run recipe (a passive effect: one render after the phase shows).
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    act(() => requestRecipe({ canvasId: "main", action: "variations", anchor, item }));
    await screen.findByTestId("make-recipe");
    await waitFor(() => expect(count()).toBe("4"));
    // The earlier run is still done: that alone does not end the new recipe.
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(screen.getByTestId("make-recipe")).toBeTruthy();
    await generateAndRun(f, 5);
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    expect(count()).toBe("1");
  });
});

describe("B4: a frame recipe runs once", () => {
  it("the count offers 1 only; Generate asks one estimate, not a batch", async () => {
    const { f } = await inFrame("rerun", record());
    const select = screen.getByTestId("make-count") as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["1"]);
    expect(select.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks()).toHaveLength(1);
    expect(screen.getByTestId("estimate-run").textContent).not.toContain("Run 4");
  });
});

describe("B5: the size asks the record's aspect at the level priced", () => {
  it("a 2K 16:9 record asks 2048 × 1152; the price, the confirm and the start carry the same values", async () => {
    const { f } = await free("rerun", genRecord({ aspect: "16:9", resolution: "2k" }));
    await waitFor(() => expect(f.priceAsks().length).toBeGreaterThan(0));
    expect(f.priceAsks().at(-1)!.body).toMatchObject({ resolution: "2k", width: 2048, height: 1152 });
    await generateAndRun(f);
    const asked = estimatedRequest(f.confirmAsks()[0]!);
    expect(asked).toMatchObject({ resolution: "2k", width: 2048, height: 1152 });
    expect(startedRequest(f.starts()[0]!)).toEqual(asked);
  });
  it("a level change in the bar asks the new level's size", async () => {
    const { f } = await free("rerun", genRecord({ aspect: "16:9", resolution: "2k" }));
    fireEvent.click(screen.getByTestId("make-settings-chip"));
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "2" } });
    await waitFor(() => expect(f.priceAsks().at(-1)!.body).toMatchObject({ resolution: "4k", width: 4096, height: 2304 }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks().at(-1)!.body).toMatchObject({ resolution: "4k", width: 4096, height: 2304 });
  });
  it("a level change in the confirm prices the new level's size", async () => {
    const { f } = await free("rerun", genRecord({ aspect: "16:9", resolution: "2k" }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const level = screen.getByTestId("estimate-confirm").querySelector<HTMLInputElement>('[data-testid="gen-level"]')!;
    fireEvent.change(level, { target: { value: "0" } });
    await waitFor(() => expect(f.confirmAsks().at(-1)!.body).toMatchObject({ resolution: "1k", width: 1024, height: 576 }));
  });
});

describe("B6: a source the server's check refuses, or that cannot be checked, is left out and named", () => {
  it("audit 19: a missing part leaves the other part of the same item in the recipe", async () => {
    const good = { itemId: SRC, part: "assets[0]" };
    const missing = { itemId: SRC, part: "assets[1]" };
    const { f } = await free("rerun", record({ sources: [good, missing] }), { notImage: new Set([missing.part]) });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect((f.confirmAsks()[0]!.body as Body).sources).toEqual([good]);
    expect(screen.getByTestId("make-recipe-note").textContent).toBe('Left out "Source one" · assets[1] (not an image the model can read): using the other 1 source.');
  });
  it("a failed check is not 'found': the source is left out and the note names it", async () => {
    const { f } = await free("rerun", record({ sources: [{ itemId: SRC, part: null }, { itemId: SRC2, part: null }], sourceItemIds: [SRC, SRC2] }), { checkError: new Set([SRC2]) });
    expect(screen.getByTestId("make-recipe-note").textContent).toBe('Left out "Source two" (could not be checked): using the other 1 source.');
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect((f.confirmAsks()[0]!.body as Body).sources).toEqual([{ itemId: SRC, part: null }]);
  });
  it("a source that is not an image the model can read, and one gone: both named; the run is Generate", async () => {
    await free("rerun", record({ sources: [{ itemId: SRC, part: null }, { itemId: "u_00000000000000000000000000000dead", part: null }], sourceItemIds: [] }), { notImage: new Set([SRC]) });
    expect(screen.getByTestId("make-recipe-note").textContent).toBe('Left out "Source one" (not an image the model can read), a source image (no longer in the library): this runs as Generate from the prompt.');
    expect(screen.getByTestId("prompt-generate").textContent).toMatch(/^Generate/);
  });
});

describe("W1: the menu tells a failed read from a picture with no record", () => {
  function renderMenu(doc = createCanvasDoc(), ids = ["n1"], nodes = new Map([["n1", card()]])) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={client}>
        <RecipeMenu canvasId="main" doc={doc} selectedIds={ids} nodes={nodes} narrow={false} />
      </QueryClientProvider>,
    );
  }
  it("a read that fails says so and still offers Remix and Use as reference", async () => {
    server({ itemError: new Set([RESULT]) });
    renderMenu();
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    await screen.findByTestId("recipe-unavailable");
    expect(screen.queryByTestId("recipe-none")).toBeNull();
    expect(screen.getAllByRole("menuitem").map((b) => b.dataset.testid)).toEqual(["recipe-remix", "recipe-reference"]);
  });
  it("an item gone says so and offers nothing", async () => {
    server({});
    renderMenu();
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    await screen.findByTestId("recipe-gone");
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  });
  it("W4: a locked frame turns every action off and says why (generationTarget)", async () => {
    const { doc, frameId, layerId } = frameDoc();
    setLocked(doc, [frameId], true, LOCAL);
    server({ items: { [RESULT]: itemWith(record()) } });
    renderMenu(doc, [layerId], new Map());
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    await screen.findByTestId("recipe-refusal");
    expect(screen.getByTestId("recipe-refusal").textContent).toContain("is locked");
    expect(screen.getAllByRole("menuitem").every((b) => b.getAttribute("aria-disabled") === "true")).toBe(true);
  });
  it("W8: Escape while the menu is reading closes it and does not reach the canvas; Tab away closes it", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    mockFetch({ "GET /api/items/*": async () => (await gate, json({ item: itemWith(record()) })) });
    const host = vi.fn();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      // The canvas host's own key handler (it clears the selection on Escape).
      <div onKeyDown={(e) => host(e.key)}>
        <QueryClientProvider client={client}>
          <RecipeMenu canvasId="main" doc={createCanvasDoc()} selectedIds={["n1"]} nodes={new Map([["n1", card()]])} narrow={false} />
        </QueryClientProvider>
        <button type="button">elsewhere</button>
      </div>,
    );
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    expect(screen.getByTestId("recipe-menu").getAttribute("aria-busy")).toBe("true");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
    expect(host).not.toHaveBeenCalledWith("Escape");
    // Open again, then focus leaves for another control.
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    const menu = screen.getByTestId("recipe-menu");
    fireEvent.blur(document.activeElement!, { relatedTarget: screen.getByText("elsewhere") });
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
    expect(menu.isConnected).toBe(false);
    open();
  });
});

describe("W2, W3: a frame recipe's price and confirm", () => {
  it("the live price asks the frame target; the confirm shows the frame, its crop, the size and aspect", async () => {
    const { f, frameId } = await inFrame("rerun", record());
    await waitFor(() => expect(f.priceAsks().length).toBeGreaterThan(0));
    expect(f.priceAsks().at(-1)!.body).toMatchObject({ canvas: { canvasId: "main", frameId } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-frame").textContent).toBe("Lands in Spring ad (1080 × 1350) · the picture is 1:1, 1024 × 1024 px, cropped: the picture is 1:1 and the frame is not.");
  });
});

describe("W5, W6: the recipe's choice stays on the recipe", () => {
  it("opening a recipe stores nothing; the person's own change is stored", async () => {
    await free("rerun", record({ model: "beta", resolution: "1k", quality: "high" }));
    expect((screen.getByTestId("gen-model") as HTMLSelectElement).value).toBe("beta");
    expect(localStorage.getItem("stash.gen.choice")).toBeNull();
    fireEvent.change(screen.getByTestId("gen-model"), { target: { value: "alpha" } });
    expect(JSON.parse(localStorage.getItem("stash.gen.choice")!)).toMatchObject({ model: "alpha" });
    expect((screen.getByTestId("gen-model") as HTMLSelectElement).value).toBe("alpha");
  });
  it("a catalog that failed to load is said, and the record's choice applies when it arrives", async () => {
    const item = itemWith(genRecord({ model: "beta", resolution: "1k", quality: "high" }));
    server({ items: { [RESULT]: item }, optionsFail: 1 });
    mount({ nodes: [card()], selectedNodeIds: ["n1"] });
    act(() => requestRecipe({ canvasId: "main", action: "rerun", anchor, item }));
    await screen.findByTestId("make-recipe");
    await waitFor(() => expect((screen.getByTestId("gen-model") as HTMLSelectElement).value).toBe("beta"));
    expect(screen.queryByTestId("make-recipe-note")).toBeNull();
  });
});

describe("W7: a finished run clears only the draft it was asked with", () => {
  it("the same text typed again after the ask is kept", async () => {
    let finish = false;
    const f = server({ items: { [RESULT]: itemWith(undefined) } });
    // Hold the job until the draft has been edited.
    f.fn.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      f.calls.push({ url, method, body, signal: init?.signal ?? null });
      const path = url.split("?")[0]!;
      if (method === "GET" && path === "/api/generate/options") return json({ options: CATALOG });
      if (method === "POST" && path === "/api/generate/estimate") return json({ estimate: estimateOf({ model: "alpha", resolution: "1k", credits: 1, spentToday: 0, dailyCap: 20, ...(body.preview ? {} : { approvalKey: hex("a_", 1) }) }) });
      if (method === "POST" && path === "/api/generate") return json({ job: jobOf({ id: hex("g_", 1), approvalKey: hex("a_", 1), canvasId: "main", credits: 1, status: "in_progress" }) }, 202);
      if (method === "GET" && path.startsWith("/api/generate/")) return json({ job: jobOf({ id: hex("g_", 1), approvalKey: hex("a_", 1), canvasId: "main", credits: 1, status: finish ? "success" : "in_progress" }) });
      return json({ error: "not found" }, 404);
    });
    mount({ nodes: [], selectedNodeIds: [] });
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    fireEvent.click(screen.getByTestId("agent-image-toggle"));
    await screen.findByTestId("gen-model");
    fireEvent.change(input(), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(phase()).toBe("running"));
    fireEvent.change(input(), { target: { value: "a red chair!" } });
    fireEvent.change(input(), { target: { value: "a red chair" } });
    finish = true;
    await waitFor(() => expect(phase()).toBe("done"), { timeout: 5000 });
    await act(() => new Promise((r) => setTimeout(r, 20)));
    expect(input().value).toBe("a red chair");
  });
});

describe("W9: each action confirmed on the mock: the started body is the estimated body", () => {
  it.each(["rerun", "remix", "variations", "reference"] as const)("%s", async (action) => {
    const gen = action === "variations" ? genRecord({ aspect: "16:9", resolution: "2k" }) : record({ aspect: "16:9", resolution: "2k" });
    const { f } = await free(action, gen);
    if (action === "reference") fireEvent.change(input(), { target: { value: "make it blue" } });
    const runs = action === "variations" ? 4 : 1;
    await generateAndRun(f, runs);
    const asked = f.confirmAsks().map(estimatedRequest);
    const started = f.starts().map(startedRequest);
    expect(asked).toHaveLength(runs);
    // A start always names the priced model and level (runBody); an ask with no stored choice is priced at the catalog default.
    expect(started).toEqual(asked.map((a) => ({ ...a, model: a.model ?? "alpha", resolution: a.resolution ?? "1k" })));
    if (action === "rerun" || action === "variations") expect(asked[0]).toMatchObject({ width: 2048, height: 1152, resolution: "2k" });
    if (action === "remix" || action === "reference") expect(asked[0]).toMatchObject({ mode: "remix", sources: [{ itemId: RESULT, part: null }] });
  });
});

it("audit 18: Use as reference prices the displayed remembered model in preview and confirmation", async () => {
  localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "beta", resolution: "1k", quality: "high" }));
  const { f } = await free("reference", undefined);
  expect((screen.getByTestId("gen-model") as HTMLSelectElement).value).toBe("beta");
  fireEvent.change(input(), { target: { value: "make it blue" } });
  await waitFor(() => expect(f.find("POST", "/api/generate/estimate").find((call) => (call.body as Body)?.preview)?.body).toMatchObject({
    mode: "remix", model: "beta", resolution: "1k", quality: "high",
  }));
  fireEvent.click(screen.getByTestId("prompt-generate"));
  await screen.findByTestId("estimate-confirm");
  expect(f.confirmAsks().map((call) => call.body)).toMatchObject([{ mode: "remix", model: "beta", resolution: "1k", quality: "high" }]);
});
