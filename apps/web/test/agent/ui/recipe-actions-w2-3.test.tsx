/**
 * W2-3 recipe actions: a generated image's stored record (`provenance.generation`) fills the make bar for Re-run, Remix,
 * Variations and Use as reference; what the catalog can no longer give is said in one line; a picture with no record
 * offers only Remix and Use as reference; Generate after an action asks the same estimate shape the bar asks today and
 * still stops at the cost confirm. Real components; every HTTP call is mocked; no start is confirmed.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { addLayer, createCanvasDoc, createFrame, LOCAL } from "@stash/doc";
import type { GenerationProvenance, GenEstimate, GenInputSlot, GenOptions, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { livePriceTiming } from "@/agent-ui/makeBar";
import { RecipeMenu, recipeAnchor, requestRecipe } from "@/agent-ui/RecipeMenu";
import { actionsFor, buildRecipe, recipeSize, recipeSourceKey, type RecipeAction, type RecipeAnchor } from "@/agent-ui/recipe";
import { __resetRunAll } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { estimateOf, json, mockFetch } from "./helpers";
import { node, openMake, renderLayer } from "./layer";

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
    {
      id: "gamma",
      label: "Gamma",
      kind: "image",
      modes: ["generate"],
      resolution: { values: ["1k"], default: "1k" },
      quality: null,
      maxSources: 0,
      settings: [{ id: "resolution", label: "Level", values: ["1k"], default: "1k", level: true }],
      slots: slots(0),
      limits: { promptMax: 4000, sourcesMax: 0, sideMin: 256, sideMax: 4096 },
    },
  ],
};

const SRC = "u_00000000000000000000000000000a01";
const RESULT = "u_00000000000000000000000000000b01";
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
const itemWith = (gen: GenerationProvenance | undefined, id = RESULT): StashItem =>
  ({ ...FIXTURES.image, id, title: "Fog chair", provenance: { ...FIXTURES.image.provenance, generation: gen } }) as StashItem;

const anchor: RecipeAnchor = { nodeId: "n1", itemId: RESULT, part: null, frameId: null, title: "Fog chair" };

type Body = { mode: string; prompt: string; sources: unknown[]; canvas?: Record<string, unknown>; model?: string; resolution?: string; quality?: string; width?: number; height?: number; preview?: boolean };
/** A fake server: the catalog, items by id (missing: 404), estimates (a confirm's gets a key), and starts (counted only). */
function server(items: Record<string, StashItem> = {}) {
  let keys = 0;
  const f = mockFetch({
    "GET /api/generate/options": () => json({ options: CATALOG, cap: { spentToday: 0, dailyCap: 20 } }),
    "GET /api/items/*": (c) => {
      const id = decodeURIComponent(c.url.split("?")[0]!.split("/").pop()!);
      return items[id] ? json({ item: items[id] }) : json({ error: "not found" }, 404);
    },
    "POST /api/generate/estimate": (c) => {
      const b = c.body as Body;
      const est: GenEstimate = estimateOf({ model: b.model ?? "alpha", resolution: b.resolution ?? "1k", quality: b.quality ?? null, credits: 1, spentToday: 0, dailyCap: 20, ...(b.preview ? {} : { approvalKey: `a_${(++keys).toString(16).padStart(32, "0")}` }) });
      return json({ estimate: est });
    },
    "POST /api/generate": () => json({ error: "no start in this test" }, 500),
  });
  const confirmAsks = () => f.find("POST", "/api/generate/estimate").filter((c) => !(c.body as Body).preview);
  return { ...f, confirmAsks, starts: () => f.find("POST", "/api/generate") };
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

const input = () => screen.getByTestId("prompt-input") as HTMLTextAreaElement;
const model = () => (screen.getByTestId("gen-model") as HTMLSelectElement).value;
const count = () => (screen.getByTestId("make-count") as HTMLSelectElement).value;
const chip = () => screen.getByTestId("make-settings-chip").textContent;

/** The layer with one free result card on the canvas, its bar's catalog loaded; then an action asked as the menu asks. */
async function act_(action: RecipeAction, gen: GenerationProvenance | undefined, items: Record<string, StashItem> = {}) {
  const item = itemWith(gen);
  const f = server({ [RESULT]: item, [SRC]: itemWith(undefined, SRC), ...items });
  const card = node("n1", { itemId: RESULT, left: 100, top: 50, cache: { title: "Fog chair", cover: "/media/x.png", width: 400, height: 400 } });
  renderLayer({ nodes: [card], selectedNodeIds: ["n1"] });
  act(() => requestRecipe({ canvasId: "main", action, anchor, item }));
  await screen.findByTestId("make-recipe");
  await screen.findByTestId("gen-model");
  return f;
}

describe("recipe.ts: each action's pre-fill from a record", () => {
  it("Re-run: the record's mode, prompt, sources, model and settings, count 1", () => {
    const r = buildRecipe("rerun", anchor, record({ model: "beta", resolution: "1k", quality: "high" }), CATALOG);
    expect(r).toMatchObject({ mode: "remix", prompt: "a red chair in fog", sources: [{ itemId: SRC, part: null }], choice: { model: "beta", resolution: "1k", quality: "high" }, count: 1, notes: [] });
  });
  it("Remix: the picture is the source, the record's prompt and model (remix-capable)", () => {
    const r = buildRecipe("remix", anchor, record({ mode: "generate", sources: [], sourceItemIds: [] }), CATALOG);
    expect(r).toMatchObject({ mode: "remix", prompt: "a red chair in fog", sources: [{ itemId: RESULT, part: null }], choice: { model: "alpha", resolution: "2k" }, count: 1, notes: [] });
  });
  it("Remix of a record whose model cannot take a source: the default model and the catalog's reason", () => {
    const r = buildRecipe("remix", anchor, record({ mode: "generate", model: "gamma", resolution: "1k", sources: [], sourceItemIds: [] }), CATALOG);
    expect(r.choice?.model).toBe("alpha");
    expect(r.notes).toEqual(["Gamma cannot remix: using Alpha."]);
  });
  it("Variations: Re-run with count 4; a 16:9 record asks its aspect by size at the level (recipeSize)", () => {
    const r = buildRecipe("variations", anchor, record({ mode: "generate", sources: [], sourceItemIds: [], aspect: "16:9" }), CATALOG);
    expect(r).toMatchObject({ mode: "generate", prompt: "a red chair in fog", sources: [], count: 4, aspect: "16:9" });
    expect(recipeSize(CATALOG, r.choice, r.aspect)).toEqual({ width: 2048, height: 1152 });
  });
  it("Use as reference: the picture as the source, an empty prompt, nothing else changed", () => {
    const r = buildRecipe("reference", anchor, record(), CATALOG);
    expect(r).toMatchObject({ mode: "remix", prompt: "", sources: [{ itemId: RESULT, part: null }], choice: null, count: 1, notes: [] });
  });
  it("cannot honour: a model gone, a level gone, a source gone: each said in words", () => {
    expect(buildRecipe("rerun", anchor, record({ model: "old-model" }), CATALOG).notes).toEqual(["old-model is no longer offered: using Alpha."]);
    expect(buildRecipe("rerun", anchor, record({ resolution: "8k" }), CATALOG).notes[0]).toMatch(/^Alpha no longer offers level 8K: using /);
    const gone = buildRecipe("rerun", anchor, record(), CATALOG, new Map([[recipeSourceKey({ itemId: SRC, part: null }), { reason: "gone", name: "a source image" }]]));
    expect(gone.mode).toBe("generate");
    expect(gone.notes).toEqual(["Left out a source image (no longer in the library): this runs as Generate from the prompt."]);
  });
  it("no record: only Remix and Use as reference; Variations is off in a frame", () => {
    expect(actionsFor(null, false).map((a) => a.action)).toEqual(["remix", "reference"]);
    expect(actionsFor(record(), false).map((a) => [a.action, a.enabled])).toEqual([["rerun", true], ["remix", true], ["variations", true], ["reference", true]]);
    expect(actionsFor(record(), true).find((a) => a.action === "variations")?.enabled).toBe(false);
  });
});

describe("Make from this: the toolbar menu", () => {
  function renderMenu() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const card = node("n1", { itemId: RESULT });
    render(
      <QueryClientProvider client={client}>
        <RecipeMenu canvasId="main" doc={createCanvasDoc()} selectedIds={["n1"]} nodes={new Map([["n1", card]])} narrow={false} />
      </QueryClientProvider>,
    );
  }
  it("a picture with no record offers only Remix and Use as reference, and says why", async () => {
    server({ [RESULT]: itemWith(undefined) });
    renderMenu();
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    await screen.findByTestId("recipe-none");
    expect(screen.getAllByRole("menuitem").map((b) => b.dataset.testid)).toEqual(["recipe-remix", "recipe-reference"]);
    expect(screen.getByTestId("recipe-none").textContent).toBe("No recipe: not a generated image");
  });
  it("a window resize closes the open menu, focus back on the tool (review rail WARN 7)", async () => {
    server({ [RESULT]: itemWith(record()) });
    renderMenu();
    const tool = screen.getByTestId("canvas-tool-recipe");
    fireEvent.click(tool);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("recipe-rerun")));
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
    expect(document.activeElement).toBe(tool);
  });
  it("a generated picture offers all four, keyboard reachable, labelled", async () => {
    server({ [RESULT]: itemWith(record()) });
    renderMenu();
    const tool = screen.getByTestId("canvas-tool-recipe");
    expect(tool.getAttribute("aria-label")).toBe("Make from this");
    fireEvent.click(tool);
    await screen.findByTestId("recipe-rerun");
    expect(screen.getAllByRole("menuitem").map((b) => b.dataset.testid)).toEqual(["recipe-rerun", "recipe-remix", "recipe-variations", "recipe-reference"]);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("recipe-rerun")));
    fireEvent.keyDown(screen.getByTestId("recipe-menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("recipe-remix"));
    fireEvent.keyDown(screen.getByTestId("recipe-menu"), { key: "Escape" });
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
  });
});

describe("the make bar after an action", () => {
  it("Re-run fills prompt, model, settings and count from the record and opens the bar", async () => {
    await act_("rerun", record({ model: "beta", resolution: "1k", quality: "high" }));
    expect(input().value).toBe("a red chair in fog");
    expect(model()).toBe("beta");
    expect(chip()).toContain("1K · High");
    expect(count()).toBe("1");
    expect(screen.getByTestId("make-recipe").textContent).toContain("Re-run of Fog chair · remix of 1 source");
    expect(screen.getByTestId("prompt-generate").textContent).toMatch(/^Remix/);
    expect(screen.queryByTestId("make-recipe-note")).toBeNull();
  });

  it("Variations sets the count select to 4, which the person can change", async () => {
    await act_("variations", record({ mode: "generate", sources: [], sourceItemIds: [] }));
    expect(count()).toBe("4");
    fireEvent.change(screen.getByTestId("make-count"), { target: { value: "2" } });
    expect(count()).toBe("2");
  });

  it("Remix puts the record's prompt in the field, selected for editing", async () => {
    await act_("remix", record({ mode: "generate", sources: [], sourceItemIds: [] }));
    expect(input().value).toBe("a red chair in fog");
    await waitFor(() => expect(document.activeElement).toBe(input()));
    await waitFor(() => expect([input().selectionStart, input().selectionEnd]).toEqual([0, "a red chair in fog".length]));
  });

  it("a record that cannot be honoured opens with the nearest choice and one plain line", async () => {
    await act_("rerun", record({ model: "old-model" }));
    expect(model()).toBe("alpha");
    const note = screen.getByTestId("make-recipe-note");
    expect(note.getAttribute("role")).toBe("status");
    expect(note.textContent).toBe("old-model is no longer offered: using Alpha.");
  });

  it("Generate after Re-run asks the same estimate shape the bar sends today and stops at the confirm", async () => {
    // Today's shape: a plain remix of the selected card from the bar.
    const plain = server({ [RESULT]: itemWith(undefined) });
    const card = node("n1", { itemId: RESULT, left: 100, top: 50 });
    const first = renderLayer({ nodes: [card], selectedNodeIds: ["n1"] });
    openMake();
    await screen.findByTestId("gen-model");
    fireEvent.change(input(), { target: { value: "a red chair in fog" } });
    fireEvent.click(screen.getByTestId("remix-button"));
    await screen.findByTestId("estimate-confirm");
    const today = plain.confirmAsks()[0]!.body as Body;
    first.unmount();
    cleanup();
    vi.unstubAllGlobals();
    __resetAgentStores();
    resetGenOptionsCache();
    localStorage.clear();

    const f = await act_("rerun", record({ sources: [{ itemId: RESULT, part: null }], sourceItemIds: [RESULT] }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const asked = f.confirmAsks()[0]!.body as Body;
    expect(Object.keys(asked).sort()).toEqual(Object.keys(today).sort());
    expect(Object.keys(asked.canvas!).sort()).toEqual(Object.keys(today.canvas!).sort());
    expect(asked).toMatchObject({ mode: "remix", prompt: "a red chair in fog", sources: [{ itemId: RESULT, part: null }], model: "alpha", resolution: "2k" });
    // The result lands beside its source: right of the card.
    expect(asked.canvas).toMatchObject({ canvasId: "main", y: 50 });
    expect((asked.canvas!.x as number) > 100).toBe(true);
    expect(f.starts()).toHaveLength(0);
  });

  it("Variations of a generate record: Generate opens one confirm for 4 runs", async () => {
    const f = await act_("variations", record({ mode: "generate", sources: [], sourceItemIds: [] }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks()).toHaveLength(4);
    expect(screen.getByTestId("estimate-run").textContent).toContain("Run 4");
    expect(f.starts()).toHaveLength(0);
  });

  it("Use as reference: an empty prompt, the picture as source; clearing the recipe returns to the bar's own state", async () => {
    await act_("reference", record());
    expect(input().value).toBe("");
    expect(screen.getByTestId("make-recipe").textContent).toContain("Use as reference of Fog chair");
    fireEvent.click(screen.getByTestId("make-recipe-clear"));
    expect(screen.queryByTestId("make-recipe")).toBeNull();
  });
  it("a 16:9 record asks its aspect by size; a price in another aspect is said in the note line", async () => {
    const f = await act_("rerun", record({ mode: "generate", sources: [], sourceItemIds: [], aspect: "16:9" }));
    // The fake server prices every request at 1:1 (estimateOf), as a model that cannot make 16:9 would.
    await waitFor(() => expect(screen.getByTestId("make-recipe-note").textContent).toBe("The record asked 16:9: this model makes 1:1."));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    // The record's level is 2K: the long side is 2048 (recipeSize mirrors the server's pixelSize).
    expect(f.confirmAsks()[0]!.body).toMatchObject({ mode: "generate", sources: [], resolution: "2k", width: 2048, height: 1152 });
    expect(f.starts()).toHaveLength(0);
  });

  it("when a Variations recipe ends the count goes back to 1", async () => {
    await act_("variations", record({ mode: "generate", sources: [], sourceItemIds: [] }));
    expect(count()).toBe("4");
    fireEvent.click(screen.getByTestId("make-recipe-clear"));
    expect(count()).toBe("1");
  });
});

describe("a picture a generation put in a frame", () => {
  function frameDoc() {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
    const layerId = addLayer(doc, { frameId, width: 400, height: 300, itemId: RESULT, itemKind: "image", part: null, media: { root: "store", path: "gen/x.png" }, mediaKind: "image" }, LOCAL);
    return { doc, frameId, layerId };
  }
  it("the selected layer is the anchor, with its frame; the menu turns Variations off", async () => {
    const { doc, frameId, layerId } = frameDoc();
    expect(recipeAnchor(doc, [layerId], new Map())).toMatchObject({ nodeId: layerId, itemId: RESULT, frameId });
    server({ [RESULT]: itemWith(record()) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <RecipeMenu canvasId="main" doc={doc} selectedIds={[layerId]} nodes={new Map()} narrow={false} />
      </QueryClientProvider>,
    );
    const tool = screen.getByTestId("canvas-tool-recipe") as HTMLButtonElement;
    expect(tool.disabled).toBe(false);
    fireEvent.click(tool);
    await screen.findByTestId("recipe-variations");
    expect(screen.getByTestId("recipe-variations").getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByTestId("recipe-rerun").getAttribute("aria-disabled")).toBeNull();
  });
  it("Re-run then Generate targets the frame: canvasId and frameId, no point and no size", async () => {
    const { doc, frameId, layerId } = frameDoc();
    const item = itemWith(record({ aspect: "16:9" }));
    const f = server({ [RESULT]: item, [SRC]: itemWith(undefined, SRC) });
    renderLayer({ doc, nodes: [], selectedNodeIds: [layerId] });
    act(() => requestRecipe({ canvasId: "main", action: "rerun", anchor: { nodeId: layerId, itemId: RESULT, part: null, frameId, title: "Fog chair" }, item }));
    await screen.findByTestId("make-recipe");
    await screen.findByTestId("gen-model");
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const asked = f.confirmAsks()[0]!.body as Body;
    expect(asked.canvas).toEqual({ canvasId: "main", frameId });
    expect(asked).not.toHaveProperty("width");
    expect(asked).not.toHaveProperty("height");
    expect(f.starts()).toHaveLength(0);
  });
});
