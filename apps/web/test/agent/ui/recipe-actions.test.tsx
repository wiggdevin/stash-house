import { addLayer, createCanvasDoc, createFrame, LOCAL, setLocked } from "@stash/doc";
import type { CanvasItemNode, GenerationProvenance, GenEstimate, GenInputSlot, GenOptions, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { livePriceTiming } from "@/agent-ui/makeBar";
import { actionsFor, buildRecipe, recipeSize, recipeSourceKey, type RecipeAction, type RecipeAnchor } from "@/agent-ui/recipe";
import { RecipeMenu, recipeAnchor, requestRecipe } from "@/agent-ui/RecipeMenu";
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
    { id: "gamma", label: "Gamma", kind: "image", modes: ["generate"], resolution: { values: ["1k"], default: "1k" }, quality: null, maxSources: 0, settings: [{ id: "resolution", label: "Level", values: ["1k"], default: "1k", level: true }], slots: slots(0), limits: { promptMax: 4000, sourcesMax: 0, sideMin: 256, sideMax: 4096 } },
  ],
};

const SRC = "u_00000000000000000000000000000a01", SRC2 = "u_00000000000000000000000000000a02", RESULT = "u_00000000000000000000000000000b01", OTHER = "u_00000000000000000000000000000c01";
const hex = (p: string, n: number) => `${p}${n.toString(16).padStart(32, "0")}`;
const record = (over: Partial<GenerationProvenance> = {}): GenerationProvenance => ({ jobId: hex("g_", 1), mode: "remix", provider: "mock", model: "alpha", prompt: "a red chair in fog", sourceItemIds: [SRC], sources: [{ itemId: SRC, part: null }], resolution: "2k", aspect: "1:1", ...over });
const genRecord = (over: Partial<GenerationProvenance> = {}) => record({ mode: "generate", sources: [], sourceItemIds: [], ...over });
const itemWith = (gen: GenerationProvenance | undefined, id = RESULT, title = "Fog chair"): StashItem => ({ ...FIXTURES.image, id, title, provenance: { ...FIXTURES.image.provenance, generation: gen } }) as StashItem;
const card = (over: Partial<CanvasItemNode> = {}) => node("n1", { itemId: RESULT, left: 100, top: 50, cache: { title: "Fog chair", cover: "/media/x.png", width: 400, height: 400 }, ...over });
const anchor: RecipeAnchor = { nodeId: "n1", itemId: RESULT, part: null, frameId: null, title: "Fog chair" };
type Body = Record<string, unknown> & { mode: string; prompt: string; sources: { itemId: string; part: string | null }[]; canvas?: Record<string, unknown>; preview?: boolean; width?: number; height?: number };
interface ServerOpts { items?: Record<string, StashItem>; itemError?: Set<string>; notImage?: Set<string>; checkError?: Set<string>; checkGate?: Promise<void>; optionsFail?: number; fixedAspect?: string; holdJob?: () => boolean }

function server(o: ServerOpts = {}) {
  const items = o.items ?? {};
  let keys = 0, starts = 0, optionsFail = o.optionsFail ?? 0;
  const f = mockFetch({
    "GET /api/generate/options": () => (optionsFail-- > 0 ? json({ error: "down" }, 503) : json({ options: CATALOG, cap: { spentToday: 0, dailyCap: 20 } })),
    "GET /api/items/*": (c) => { const id = decodeURIComponent(c.url.split("?")[0]!.split("/").pop()!); return o.itemError?.has(id) ? json({ error: "boom" }, 500) : items[id] ? json({ item: items[id] }) : json({ error: "not found" }, 404); },
    "POST /api/generate/estimate": async (c) => {
      const b = c.body as Body;
      if (b.prompt === "source check" && o.checkGate) await o.checkGate;
      for (const s of b.sources) {
        if (o.checkError?.has(s.itemId)) return json({ error: "boom" }, 500);
        if (!items[s.itemId]) return json({ error: `source ${s.itemId} not found`, code: "source_not_found" }, 404);
        if (o.notImage?.has(s.part ?? s.itemId)) return json({ error: `source ${s.itemId} has no image`, code: "source_not_image" }, 422);
      }
      const w = typeof b.width === "number" ? b.width : 1024, h = typeof b.height === "number" ? b.height : 1024, frameId = b.canvas?.frameId as string | undefined;
      const est: GenEstimate = estimateOf({
        model: (b.model as string) ?? "alpha", resolution: (b.resolution as string) ?? "1k", quality: (b.quality as string) ?? null,
        aspect: o.fixedAspect ?? (w === h ? "1:1" : Math.abs(w / h - 16 / 9) < 0.01 ? "16:9" : `${w}:${h}`), width: w, height: h, credits: 1, spentToday: 0, dailyCap: 20,
        ...(frameId ? { frame: { id: frameId, width: 1080, height: 1350, crop: true, smaller: false, name: "Spring ad" } } : {}),
        ...(b.preview ? {} : { approvalKey: hex("a_", ++keys) }),
      });
      return json({ estimate: est });
    },
    "POST /api/generate": (c) => json({ job: jobOf({ id: hex("g_", ++starts), approvalKey: (c.body as { approved: { key: string } }).approved.key, canvasId: "main", credits: 1, status: o.holdJob?.() ? "in_progress" : "success" }) }, 202),
    "GET /api/generate/*": (c) => json({ job: jobOf({ id: c.url.split("?")[0]!.split("/").pop()!, canvasId: "main", credits: 1, status: o.holdJob?.() ? "in_progress" : "success" }) }),
  });
  const estimates = () => f.find("POST", "/api/generate/estimate").filter((c) => (c.body as Body).prompt !== "source check");
  return { ...f, confirmAsks: () => estimates().filter((c) => !(c.body as Body).preview), priceAsks: () => estimates().filter((c) => (c.body as Body).preview), starts: () => f.find("POST", "/api/generate") };
}

const strip = (c: Call, keys: string[]) => Object.fromEntries(Object.entries(c.body as Record<string, unknown>).filter(([k]) => !keys.includes(k)));
const startedRequest = (c: Call) => strip(c, ["approved", "maxCredits", "provider"]);
const estimatedRequest = (c: Call) => strip(c, ["replaces", "preview"]);

type LayerProps = ComponentProps<typeof CanvasAgentLayer>;
function mount(props: Partial<LayerProps>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let cur: LayerProps = { canvasId: "main", doc: createCanvasDoc(), selectedNodeIds: [], nodes: [], viewport: { x: 640, y: 400, zoom: 1 }, ...props };
  const ui = () => <QueryClientProvider client={client}><CanvasAgentLayer {...cur} /></QueryClientProvider>;
  const r = render(ui());
  return { ...r, update: (p: Partial<LayerProps>) => { cur = { ...cur, ...p }; r.rerender(ui()); } };
}
function renderMenu(doc = createCanvasDoc(), ids = ["n1"], nodes = new Map([["n1", card()]])) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}><RecipeMenu canvasId="main" doc={doc} selectedIds={ids} nodes={nodes} narrow={false} /></QueryClientProvider>);
}
function frameDoc() {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "ad", presetId: "ad-portrait", x: 0, y: 0 }, LOCAL);
  const layerId = addLayer(doc, { frameId, width: 400, height: 300, itemId: RESULT, itemKind: "image", part: null, media: { root: "store", path: "gen/x.png" }, mediaKind: "image" }, LOCAL);
  return { doc, frameId, layerId };
}

const input = () => screen.getByTestId("prompt-input") as HTMLTextAreaElement;
const model = () => (screen.getByTestId("gen-model") as HTMLSelectElement).value;
const count = () => (screen.getByTestId("make-count") as HTMLSelectElement).value;
const phase = () => screen.queryByTestId("generation-status")?.getAttribute("data-phase") ?? null;

async function free(action: RecipeAction, gen: GenerationProvenance | undefined, o: ServerOpts = {}) {
  const item = itemWith(gen);
  const f = server({ ...o, items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC, "Source one"), [SRC2]: itemWith(undefined, SRC2, "Source two"), ...o.items } });
  const m = mount({ nodes: [card()], selectedNodeIds: ["n1"] });
  act(() => requestRecipe({ canvasId: "main", action, anchor, item }));
  await screen.findByTestId("make-recipe");
  await screen.findByTestId("gen-model");
  return { f, m, item };
}
async function inFrame(action: RecipeAction, gen: GenerationProvenance) {
  const { doc, frameId, layerId } = frameDoc(), item = itemWith(gen);
  const f = server({ items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC) } });
  const m = mount({ doc, nodes: [], selectedNodeIds: [layerId] });
  act(() => requestRecipe({ canvasId: "main", action, anchor: { nodeId: layerId, itemId: RESULT, part: null, frameId, title: "Fog chair" }, item }));
  await screen.findByTestId("make-recipe");
  await screen.findByTestId("gen-model");
  return { f, m, doc, frameId, layerId };
}
async function generateAndRun(f: ReturnType<typeof server>, runs = 1) {
  fireEvent.click(screen.getByTestId("prompt-generate"));
  await screen.findByTestId("estimate-confirm");
  fireEvent.click(screen.getByTestId("estimate-run"));
  await waitFor(() => expect(f.starts()).toHaveLength(runs));
}

beforeEach(() => { __resetAgentStores(); sessionStorage.clear(); __resetRunAll(); resetGenOptionsCache(); localStorage.clear(); livePriceTiming.delayMs = 1; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); livePriceTiming.delayMs = 400; });

describe("recipe.ts pure logic & toolbar menu", () => {
  it("computes pre-fills, notes for missing model/level/source, recipeSize, and action availability", () => {
    expect(buildRecipe("rerun", anchor, record({ model: "beta", resolution: "1k", quality: "high" }), CATALOG)).toMatchObject({ mode: "remix", prompt: "a red chair in fog", sources: [{ itemId: SRC, part: null }], choice: { model: "beta", resolution: "1k", quality: "high" }, count: 1, notes: [] });
    expect(buildRecipe("remix", anchor, genRecord(), CATALOG)).toMatchObject({ mode: "remix", sources: [{ itemId: RESULT, part: null }], choice: { model: "alpha", resolution: "2k" }, notes: [] });
    expect(buildRecipe("remix", anchor, genRecord({ model: "gamma", resolution: "1k" }), CATALOG)).toMatchObject({ choice: { model: "alpha" }, notes: ["Gamma cannot remix: using Alpha."] });
    const v = buildRecipe("variations", anchor, genRecord({ aspect: "16:9" }), CATALOG);
    expect(v).toMatchObject({ count: 4, aspect: "16:9" });
    expect(recipeSize(CATALOG, v.choice, v.aspect)).toEqual({ width: 2048, height: 1152 });
    expect(recipeSize(CATALOG, v.choice, "1:1")).toEqual({ width: 2048, height: 2048 }); // sent, or a wide source would set the shape
    expect(buildRecipe("reference", anchor, record(), CATALOG)).toMatchObject({ mode: "remix", prompt: "", sources: [{ itemId: RESULT, part: null }], choice: null });
    expect(buildRecipe("rerun", anchor, record({ model: "old-model" }), CATALOG).notes).toEqual(["old-model is no longer offered: using Alpha."]);
    expect(buildRecipe("rerun", anchor, record({ resolution: "8k" }), CATALOG).notes[0]).toMatch(/^Alpha no longer offers level 8K: using /);
    const gone = buildRecipe("rerun", anchor, record(), CATALOG, new Map([[recipeSourceKey({ itemId: SRC, part: null }), { reason: "gone", name: "a source image" }]]));
    expect(gone).toMatchObject({ mode: "generate", notes: ["Left out a source image (no longer in the library): this runs as Generate from the prompt."] });
    expect(actionsFor(null, false).map((a) => a.action)).toEqual(["remix", "reference"]);
    expect(actionsFor(record(), false).map((a) => [a.action, a.enabled])).toEqual([["rerun", true], ["remix", true], ["variations", true], ["reference", true]]);
    expect(actionsFor(record(), true).find((a) => a.action === "variations")?.enabled).toBe(false);
  });

  it("toolbar menu handles no-record, failed read, gone item, locked frame, keyboard nav, resize, and Escape/blur while loading", async () => {
    // Generated item: all 4 actions, keyboard ArrowDown, Escape, resize
    server({ items: { [RESULT]: itemWith(record()) } });
    renderMenu();
    const tool = screen.getByTestId("canvas-tool-recipe");
    fireEvent.click(tool);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("recipe-rerun")));
    expect(screen.getAllByRole("menuitem").map((b) => b.dataset.testid)).toEqual(["recipe-rerun", "recipe-remix", "recipe-variations", "recipe-reference"]);
    fireEvent.keyDown(screen.getByTestId("recipe-menu"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(screen.getByTestId("recipe-remix"));
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
    expect(document.activeElement).toBe(tool);

    // No record -> Remix + Reference only
    cleanup(); server({ items: { [RESULT]: itemWith(undefined) } });
    renderMenu(); fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    expect((await screen.findByTestId("recipe-none")).textContent).toBe("No recipe: not a generated image");
    expect(screen.getAllByRole("menuitem").map((b) => b.dataset.testid)).toEqual(["recipe-remix", "recipe-reference"]);

    // Read error -> unavailable + Remix/Reference; Gone -> empty
    cleanup(); server({ itemError: new Set([RESULT]) });
    renderMenu(); fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    await screen.findByTestId("recipe-unavailable");
    expect(screen.getAllByRole("menuitem").map((b) => b.dataset.testid)).toEqual(["recipe-remix", "recipe-reference"]);

    cleanup(); server({});
    renderMenu(); fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    await screen.findByTestId("recipe-gone");
    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);

    // Locked frame -> refusal disables all actions
    cleanup();
    const { doc, frameId, layerId } = frameDoc();
    expect(recipeAnchor(doc, [layerId], new Map())).toMatchObject({ nodeId: layerId, itemId: RESULT, frameId });
    setLocked(doc, [frameId], true, LOCAL);
    server({ items: { [RESULT]: itemWith(record()) } });
    renderMenu(doc, [layerId], new Map());
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    expect((await screen.findByTestId("recipe-refusal")).textContent).toContain("is locked");
    expect(screen.getAllByRole("menuitem").every((b) => b.getAttribute("aria-disabled") === "true")).toBe(true);

    // Escape while loading does not reach canvas host; blur closes
    cleanup();
    const gate = deferred<void>(), host = vi.fn();
    mockFetch({ "GET /api/items/*": async () => (await gate.promise, json({ item: itemWith(record()) })) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<div onKeyDown={(e) => host(e.key)}><QueryClientProvider client={client}><RecipeMenu canvasId="main" doc={createCanvasDoc()} selectedIds={["n1"]} nodes={new Map([["n1", card()]])} narrow={false} /></QueryClientProvider><button type="button">elsewhere</button></div>);
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    expect(screen.getByTestId("recipe-menu").getAttribute("aria-busy")).toBe("true");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
    expect(host).not.toHaveBeenCalledWith("Escape");
    fireEvent.click(screen.getByTestId("canvas-tool-recipe"));
    fireEvent.blur(document.activeElement!, { relatedTarget: screen.getByText("elsewhere") });
    expect(screen.queryByTestId("recipe-menu")).toBeNull();
    gate.resolve();
  });
});

describe("make bar prefill, confirm, live sizing, choice persistence, and source checks", () => {
  it("prefills Re-run, Remix (selects prompt), Variations (count 4 -> clear -> 1), Reference (uses remembered model), and fallback notes", async () => {
    await free("rerun", record({ model: "beta", resolution: "1k", quality: "high" }));
    expect(input().value).toBe("a red chair in fog");
    expect(model()).toBe("beta");
    expect(screen.getByTestId("make-settings-chip").textContent).toContain("1K · High");
    expect(screen.getByTestId("make-recipe").textContent).toContain("Re-run of Fog chair · remix of 1 source");
    expect(localStorage.getItem("stash.gen.choice")).toBeNull();
    fireEvent.change(screen.getByTestId("gen-model"), { target: { value: "alpha" } });
    expect(JSON.parse(localStorage.getItem("stash.gen.choice")!)).toMatchObject({ model: "alpha" });

    cleanup(); __resetAgentStores(); resetGenOptionsCache(); localStorage.clear();
    await free("remix", genRecord());
    await waitFor(() => expect([input().selectionStart, input().selectionEnd]).toEqual([0, "a red chair in fog".length]));

    cleanup(); __resetAgentStores(); resetGenOptionsCache(); localStorage.clear();
    await free("variations", genRecord());
    expect(count()).toBe("4");
    fireEvent.change(screen.getByTestId("make-count"), { target: { value: "2" } });
    expect(count()).toBe("2");
    fireEvent.click(screen.getByTestId("make-recipe-clear"));
    expect(screen.queryByTestId("make-recipe")).toBeNull();
    expect(count()).toBe("1");

    // Remembered model applies to Use as reference in preview and confirm (audit 18)
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    localStorage.setItem("stash.gen.choice", JSON.stringify({ model: "beta", resolution: "1k", quality: "high" }));
    const { f } = await free("reference", undefined);
    expect(model()).toBe("beta");
    fireEvent.change(input(), { target: { value: "make it blue" } });
    await waitFor(() => expect(f.priceAsks().at(-1)?.body).toMatchObject({ mode: "remix", model: "beta", resolution: "1k", quality: "high" }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(f.confirmAsks().map((c) => c.body)).toMatchObject([{ mode: "remix", model: "beta", resolution: "1k", quality: "high" }]);
  });

  it("matches plain remix estimate shape, reports aspect mismatch & level changes in bar/confirm, and applies catalog on retry", async () => {
    const plain = server({ items: { [RESULT]: itemWith(undefined) } });
    const first = renderLayer({ nodes: [card()], selectedNodeIds: ["n1"] });
    openMake(); await screen.findByTestId("gen-model");
    fireEvent.change(input(), { target: { value: "a red chair in fog" } });
    fireEvent.click(screen.getByTestId("remix-button"));
    await screen.findByTestId("estimate-confirm");
    const today = plain.confirmAsks()[0]!.body as Body;
    first.unmount(); cleanup(); vi.unstubAllGlobals(); __resetAgentStores(); resetGenOptionsCache(); localStorage.clear();

    const { f } = await free("rerun", record({ sources: [{ itemId: RESULT, part: null }], sourceItemIds: [RESULT] }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const asked = f.confirmAsks()[0]!.body as Body;
    // A re-run also names its recorded 1:1 shape; without a size the source's shape would be used.
    expect(Object.keys(asked).sort()).toEqual([...Object.keys(today), "height", "width"].sort());
    expect(asked.width).toBe(asked.height);
    expect(asked.canvas).toMatchObject({ canvasId: "main", y: 50 });
    expect((asked.canvas!.x as number) > 100).toBe(true);

    // 16:9 record: level change in bar & confirm updates size; mismatched aspect noted
    cleanup(); vi.unstubAllGlobals(); __resetAgentStores(); resetGenOptionsCache();
    const r2 = await free("rerun", genRecord({ aspect: "16:9", resolution: "2k" }), { fixedAspect: "1:1" });
    await waitFor(() => expect(screen.getByTestId("make-recipe-note").textContent).toBe("The record asked 16:9: this model makes 1:1."));
    fireEvent.click(screen.getByTestId("make-settings-chip"));
    fireEvent.change(screen.getByTestId("gen-level"), { target: { value: "2" } });
    await waitFor(() => expect(r2.f.priceAsks().at(-1)!.body).toMatchObject({ resolution: "4k", width: 4096, height: 2304 }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    const levelIn = screen.getByTestId("estimate-confirm").querySelector<HTMLInputElement>('[data-testid="gen-level"]')!;
    fireEvent.change(levelIn, { target: { value: "0" } });
    await waitFor(() => expect(r2.f.confirmAsks().at(-1)!.body).toMatchObject({ resolution: "1k", width: 1024, height: 576 }));

    // Catalog failure on first read still applies record model once loaded
    cleanup(); vi.unstubAllGlobals(); __resetAgentStores(); resetGenOptionsCache();
    const item = itemWith(genRecord({ model: "beta", resolution: "1k", quality: "high" }));
    server({ items: { [RESULT]: item }, optionsFail: 1 });
    mount({ nodes: [card()], selectedNodeIds: ["n1"] });
    act(() => requestRecipe({ canvasId: "main", action: "rerun", anchor, item }));
    await screen.findByTestId("make-recipe");
    await waitFor(() => expect(model()).toBe("beta"));
  });

  it("drops slow reads on deselect/unmount (B1), ends recipe on selection/replace/delete/doc-update (B2), and ends only on its own run (B3)", async () => {
    const gate = deferred<void>(), item = itemWith(record());
    server({ items: { [RESULT]: item, [SRC]: itemWith(undefined, SRC) }, checkGate: gate.promise });
    const m1 = mount({ nodes: [card(), node("n2", { itemId: OTHER })], selectedNodeIds: ["n1"] });
    act(() => requestRecipe({ canvasId: "main", action: "rerun", anchor, item }));
    m1.update({ selectedNodeIds: ["n2"] });
    await act(async () => { gate.resolve(); await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByTestId("make-recipe")).toBeNull();
    expect(localStorage.getItem("stash.gen.choice")).toBeNull();

    // B2: deselect closes confirm; replace itemId ends recipe; delete ends recipe & resets count; frame doc replace ends recipe
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const r1 = await free("rerun", record());
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    r1.m.update({ selectedNodeIds: [] });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();

    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const r2 = await free("variations", genRecord());
    r2.m.update({ nodes: [card({ itemId: OTHER })] });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    expect(count()).toBe("1");

    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const rf = await inFrame("rerun", record());
    act(() => { rf.doc.transact(() => (rf.doc.getMap("artboards").get(rf.layerId) as Y.Map<unknown>).set("itemId", OTHER)); });
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());

    // B3: finished count-1 run then Variations; earlier run done does not end new recipe; Variations ends on its own batch
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const r3 = await free("rerun", record());
    await generateAndRun(r3.f);
    await waitFor(() => expect(phase()).toBe("done"));
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    act(() => requestRecipe({ canvasId: "main", action: "variations", anchor, item: r3.item }));
    await screen.findByTestId("make-recipe");
    await waitFor(() => expect(count()).toBe("4"));
    await generateAndRun(r3.f, 5);
    await waitFor(() => expect(screen.queryByTestId("make-recipe")).toBeNull());
    expect(count()).toBe("1");
  });

  it("handles B4 frame count=1 & target, B6 source checks (missing part, failed check, gone -> Generate), and W7 draft preservation", async () => {
    const rf = await inFrame("rerun", record({ aspect: "16:9" }));
    const sel = screen.getByTestId("make-count") as HTMLSelectElement;
    expect([...sel.options].map((o) => o.value)).toEqual(["1"]);
    expect(sel.disabled).toBe(true);
    await waitFor(() => expect(rf.f.priceAsks().at(-1)?.body).toMatchObject({ canvas: { canvasId: "main", frameId: rf.frameId } }));
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-confirm");
    expect(rf.f.confirmAsks()[0]!.body).toMatchObject({ canvas: { canvasId: "main", frameId: rf.frameId } });
    expect(rf.f.confirmAsks()[0]!.body).not.toHaveProperty("width");
    expect(screen.getByTestId("estimate-frame").textContent).toBe("Lands in Spring ad (1080 × 1350) · the picture is 1:1, 1024 × 1024 px, cropped: the picture is 1:1 and the frame is not.");

    // B6: missing part leaves other part (audit 19)
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    const good = { itemId: SRC, part: "assets[0]" }, bad = { itemId: SRC, part: "assets[1]" };
    const b1 = await free("rerun", record({ sources: [good, bad] }), { notImage: new Set([bad.part]) });
    expect(screen.getByTestId("make-recipe-note").textContent).toBe('Left out "Source one" · assets[1] (not an image the model can read): using the other 1 source.');
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    expect((b1.f.confirmAsks()[0]!.body as Body).sources).toEqual([good]);

    // B6: check error drops source; all bad/gone switches to Generate
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    await free("rerun", record({ sources: [{ itemId: SRC, part: null }, { itemId: SRC2, part: null }], sourceItemIds: [SRC, SRC2] }), { checkError: new Set([SRC2]) });
    expect(screen.getByTestId("make-recipe-note").textContent).toBe('Left out "Source two" (could not be checked): using the other 1 source.');

    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    await free("rerun", record({ sources: [{ itemId: SRC, part: null }, { itemId: "u_00000000000000000000000000000dead", part: null }], sourceItemIds: [] }), { notImage: new Set([SRC]) });
    expect(screen.getByTestId("make-recipe-note").textContent).toBe('Left out "Source one" (not an image the model can read), a source image (no longer in the library): this runs as Generate from the prompt.');
    expect(screen.getByTestId("prompt-generate").textContent).toMatch(/^Generate/);

    // W7: re-typing same prompt after run started keeps draft when run finishes
    cleanup(); __resetAgentStores(); resetGenOptionsCache();
    let hold = true;
    server({ items: { [RESULT]: itemWith(undefined) }, holdJob: () => hold });
    mount({ nodes: [], selectedNodeIds: [] });
    openMake(); await screen.findByTestId("gen-model");
    fireEvent.change(input(), { target: { value: "a red chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate")); await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(phase()).toBe("running"));
    fireEvent.change(input(), { target: { value: "a red chair!" } });
    fireEvent.change(input(), { target: { value: "a red chair" } });
    hold = false;
    await waitFor(() => expect(phase()).toBe("done"), { timeout: 5000 });
    expect(input().value).toBe("a red chair");
  });

  it.each(["rerun", "remix", "variations", "reference"] as const)("W9: started body equals estimated body for %s", async (action) => {
    const gen = action === "variations" ? genRecord({ aspect: "16:9", resolution: "2k" }) : record({ aspect: "16:9", resolution: "2k" });
    const { f } = await free(action, gen);
    if (action === "reference") fireEvent.change(input(), { target: { value: "make it blue" } });
    const runs = action === "variations" ? 4 : 1;
    await generateAndRun(f, runs);
    const asked = f.confirmAsks().map(estimatedRequest), started = f.starts().map(startedRequest);
    expect(asked).toHaveLength(runs);
    expect(started).toEqual(asked.map((a) => ({ ...a, model: a.model ?? "alpha", resolution: a.resolution ?? "1k" })));
    if (action === "rerun" || action === "variations") expect(asked[0]).toMatchObject({ width: 2048, height: 1152, resolution: "2k" });
    if (action === "remix" || action === "reference") expect(asked[0]).toMatchObject({ mode: "remix", sources: [{ itemId: RESULT, part: null }] });
  });
});
