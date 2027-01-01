import { addCard, createCanvasDoc, getCard, LOCAL, ops, setItemParts } from "@stash/doc";
import type { CanvasItemNode, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { fixtureScope } from "../fixture-store";

const push = vi.fn();
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ push, refresh: vi.fn() }) }));
vi.mock("@/lib/auth/page-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/page-context")>()),
  pageStoreScope: async () => ({ ...fixtureScope(), role: "owner" }),
}));

import CanvasPage from "@/app/canvas/[canvasId]/page";
import { CanvasDots, dotGrid } from "@/canvas/CanvasDots";
import { CanvasList } from "@/canvas/CanvasList";
import { CanvasNode } from "@/canvas/CanvasNode";
import { CanvasCardNode } from "@/canvas/cards/CanvasCardNode";
import { COARSE_HIT, coarseHit, Handles } from "@/canvas/Handles";
import { partCaption, partCaptionText, partRatios, resolvePart } from "@/canvas/part";
import { rememberCanvas, resolveRecentCanvas } from "@/canvas/recent";
import { canvasEmpty, statusLabel } from "@/canvas/status-label";
import { useChrome, type ChromeMeasure } from "@/canvas/useChrome";
import { edgeFadeOf, fadeMask } from "@/canvas/useEdgeFade";
import { MAX_ZOOM, MIN_ZOOM } from "@/canvas/viewport";
import { rectOf, renderHost, stubFetch } from "./helpers";

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete window.stash;
  document.querySelectorAll("[data-agent-dock-root]").forEach((n) => n.remove());
});

describe("recent canvas & page route", () => {
  it("validates stored recent id against scoped list and isolates workspaces", async () => {
    rememberCanvas("gone", "west", "google");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ canvases: [{ id: "live" }] })));
    expect(await resolveRecentCanvas("west", "google", new AbortController().signal)).toBeNull();
    rememberCanvas("live", "west", "google");
    expect(await resolveRecentCanvas("west", "google", new AbortController().signal)).toBe("live");
    expect(fetch).toHaveBeenCalledWith("/api/w/west/canvases", expect.anything());

    rememberCanvas("same", "west", "google");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ canvases: [{ id: "same" }] })));
    expect(await resolveRecentCanvas("east", "google", new AbortController().signal)).toBeNull();
    expect(await resolveRecentCanvas("west", "google", new AbortController().signal)).toBe("same");
  });

  it("canvas page 404s invalid or unregistered ids and renders host for valid id", async () => {
    await expect(CanvasPage({ params: Promise.resolve({ canvasId: "a:b" }) })).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    await expect(CanvasPage({ params: Promise.resolve({ canvasId: "missing" }) })).rejects.toMatchObject({ digest: expect.stringContaining("404") });
    const actor = fixtureScope("main");
    const el = await CanvasPage({ params: Promise.resolve({ canvasId: "main" }) });
    expect(el.props.capabilities.openActorKey).toBe(JSON.stringify([actor.workspaceId, actor.userId]));
    expect(el.props.children.props.canvasId).toBe("main");
  });
});

describe("CanvasDots, chrome, handles & edge fade", () => {
  const viewport = { x: 0, y: 0, zoom: 1 };
  function mountDots({ fine = true, reduce = false } = {}) {
    const media = new EventTarget();
    vi.stubGlobal("matchMedia", (q: string) => Object.assign(media, { matches: (!q.includes("pointer: fine") || fine) && (!q.includes("prefers-reduced-motion: no-preference") || !reduce) }));
    const ctx = { scale: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn() };
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const { container, rerender } = render(<CanvasDots viewport={viewport} />);
    const move = (pointerType = "mouse", buttons = 0) => { fireEvent.pointerMove(container, { pointerType, buttons, clientX: 100, clientY: 100 }); vi.advanceTimersByTime(220); };
    return { container, context, ctx, move, rerender, patch: container.querySelector("canvas")! };
  }

  it("dotGrid keeps readable pitch and pulls only on fine-pointer mouse hover", () => {
    expect(dotGrid(viewport)).toEqual({ x: 20, y: 20, step: 40 });
    expect(dotGrid({ x: -100.5, y: 80, zoom: 0.75 })).toEqual({ x: -85.5, y: 95, step: 30 });
    for (const zoom of [MIN_ZOOM, 0.16, 2, MAX_ZOOM]) {
      const { step } = dotGrid({ ...viewport, zoom });
      expect(step).toBeGreaterThanOrEqual(16);
      expect(step).toBeLessThanOrEqual(64);
      expect(Number.isInteger(Math.log2(step / (40 * zoom)))).toBe(true);
    }
    vi.useFakeTimers();
    for (const prefs of [{ reduce: true }, { fine: false }]) {
      const { move, patch, context } = mountDots(prefs);
      move();
      expect(patch.hidden).toBe(true);
      expect(context).not.toHaveBeenCalled();
      cleanup();
    }
    const { move, patch, ctx, container, rerender } = mountDots();
    expect(patch.getAttribute("aria-hidden")).toBe("true");
    move("touch"); expect(patch.hidden).toBe(true);
    move(); expect(patch.hidden).toBe(false);
    expect(ctx.fillRect).toHaveBeenCalledWith(124 + 40 - 3 - 1, 123, 2, 2);
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.pointerLeave(container);
    vi.advanceTimersByTime(64); expect(patch.hidden).toBe(false);
    vi.advanceTimersByTime(160); expect(patch.hidden).toBe(true);
    move(); fireEvent.pointerDown(container); expect(patch.hidden).toBe(true);
    move("mouse", 1); expect(patch.hidden).toBe(true);
    move(); rerender(<CanvasDots viewport={{ ...viewport, zoom: 2 }} />); expect(patch.hidden).toBe(true);
  });

  it("statusLabel, canvasEmpty, coarse hit ring & edge fade mask behave as specified", () => {
    expect(statusLabel("synced", 1, 0)).toBe("Synced · 1 item");
    expect(statusLabel("synced", 0, 1)).toBe("Synced · 0 items · 1 frame");
    expect(statusLabel("local", 3, 2)).toBe("Local · 3 items · 2 frames");
    expect(statusLabel("connecting", 2, 0)).toBe("Connecting · 2 items");
    expect(statusLabel("whatever", 2, 0)).toBe("Offline · 2 items");
    expect([canvasEmpty(0, 0, 0), canvasEmpty(0, 0, 1), canvasEmpty(1, 0, 0), canvasEmpty(0, 1, 0)]).toEqual([true, false, false, false]);

    expect(COARSE_HIT).toBe(44);
    expect(coarseHit(18, 1).style["--coarse-pad"]).toBe("13px");
    expect(coarseHit(18, 0.5).style["--coarse-pad"]).toBe("6.5px");
    expect(coarseHit(12, 2).style["--coarse-pad"]).toBe("32px");
    render(<div style={{ position: "relative", width: 100, height: 100 }}><Handles zoom={2} testId={(h) => `h-${h}`} label="Resize" onDown={() => {}} /></div>);
    const se = screen.getByTestId("h-se");
    expect(se.className).toContain("pointer-coarse:before:absolute");
    expect(se.style.getPropertyValue("--coarse-pad")).toBe("6.5px");
    expect((se.firstElementChild as HTMLElement).style.width).toBe("4.5px");

    expect(edgeFadeOf({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 })).toEqual({ start: false, end: false });
    expect(edgeFadeOf({ scrollLeft: 0, scrollWidth: 500, clientWidth: 300 })).toEqual({ start: false, end: true });
    expect(edgeFadeOf({ scrollLeft: 100, scrollWidth: 500, clientWidth: 300 })).toEqual({ start: true, end: true });
    expect(edgeFadeOf({ scrollLeft: 200, scrollWidth: 500, clientWidth: 300 })).toEqual({ start: true, end: false });
    expect(fadeMask({ start: false, end: false })).toBeUndefined();
    expect(fadeMask({ start: false, end: true })?.maskImage).toBe("linear-gradient(to right, #000, #000 calc(100% - 24px), transparent)");
    expect(fadeMask({ start: true, end: false })?.maskImage).toBe("linear-gradient(to right, transparent, #000 24px, #000)");
  });

  it("useChrome re-measures when the dock aside inline visibility alone changes", async () => {
    const root = document.createElement("div");
    root.setAttribute("data-agent-dock-root", "");
    const aside = document.createElement("aside");
    aside.style.visibility = "hidden";
    const pill = document.createElement("div");
    pill.dataset.testid = "agent-pill";
    pill.getBoundingClientRect = () => rectOf(200, 40, 300, 700);
    aside.appendChild(pill);
    root.appendChild(aside);
    document.body.appendChild(root);
    let seen: ChromeMeasure | null = null;
    function Probe() {
      const ref = useRef<HTMLDivElement>(null);
      seen = useChrome(ref);
      return <div ref={(el) => { ref.current = el; if (el) el.getBoundingClientRect = () => rectOf(1000, 800); }} />;
    }
    render(<Probe />);
    await new Promise((r) => setTimeout(r, 60));
    expect(seen!.chrome).toBeNull();
    aside.style.visibility = "";
    await waitFor(() => expect(seen!.chrome).toEqual({ left: 300, right: 500, top: 700 }), { timeout: 500 });
  });
});

describe("CanvasList", () => {
  const authority = { mode: "open", workspaceId: "test", userId: "test" } as const;
  const recent = { id: "night", title: "Night Drive", createdAt: "2026-12-18T01:00:00Z", makes: 2 };
  const older = { id: "field", title: "Field Notes", createdAt: "2026-11-15T12:00:00Z", makes: 0 };
  const pictures = ["/media/store/loop.gif", ...Array.from({ length: 6 }, (_, i) => `/media/library/${i}.jpg`)];

  it.each([
    [0, 0, 1, 1], [1, 1, 1, 1], [2, 2, 2, 1], [3, 3, 3, 2],
    [4, 3, 3, 2], [5, 3, 3, 2], [6, 6, 3, 3], [7, 6, 3, 3],
  ] as const)("lays out %i covers in the same clipped 4:3 box", (total, shown, cols, rows) => {
    render(<CanvasList initial={[{ ...recent, covers: pictures.slice(0, total) }]} authority={authority} />);
    const grid = screen.getByRole("link", { name: recent.title }).firstElementChild;
    if (!grid) throw new Error("Missing collage");
    for (const token of ["aspect-[4/3]", "rounded-grid", "overflow-hidden", "bg-placeholder", `grid-cols-${cols}`, `grid-rows-${rows}`]) {
      expect(grid.classList.contains(token)).toBe(true);
    }
    const images = [...grid.querySelectorAll("img")];
    expect(images.map((img) => img.dataset.original)).toEqual(pictures.slice(0, shown));
    images.forEach((img, i) => {
      const cell = grid.children[i];
      if (!cell) throw new Error("Missing picture cell");
      const large = i === 0 && shown >= 3;
      expect(cell.contains(img)).toBe(true);
      expect(cell.classList.contains("col-span-2")).toBe(large);
      expect(cell.classList.contains("row-span-2")).toBe(large);
      const scaled = cell.querySelectorAll('[class*="group-hover:scale-"]');
      expect(scaled).toHaveLength(1);
      expect(scaled[0]?.classList).toContain("motion-safe:group-hover:scale-[1.02]");
      expect([img.getAttribute("loading"), img.getAttribute("alt"), img.classList.contains("object-cover")]).toEqual(["lazy", "", true]);
      const share = large ? 2 / 3 : 1 / cols;
      expect(img.sizes).toBe([
        "auto",
        `(min-width: 1220px) ${large ? 249 : cols === 3 ? 125 : cols === 2 ? 187 : 374}px`,
        `(min-width: 1024px) calc((100vw - 100px) / 3 * ${share})`,
        `(min-width: 640px) calc((100vw - 60px) / 2 * ${share})`,
        `(min-width: 600px) calc((100vw - 44px) * ${share})`,
        `calc((100vw - 32px) * ${share})`,
      ].join(", "));
      expect(new URL(img.src).searchParams.get("w")).toBe(large || shown === 1 ? "640" : "320");
      expect(img.srcset).toContain("?w=");
    });
    if (shown >= 3) expect(images[0]?.sizes).not.toBe(images[1]?.sizes);
  });

  it("tries the original, promotes spares and resizes the remaining previews after failures", () => {
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    render(<CanvasList initial={[{ ...recent, covers: pictures }]} authority={authority} />);
    const link = screen.getByRole("link", { name: recent.title });
    const images = () => [...link.querySelectorAll("img")];
    expect(images()[0]?.src).toContain("&still=1");
    for (const [index, next] of [6, 3, 3, 3, 2, 1, 0].entries()) {
      const before = images();
      const first = before[0];
      if (!first) throw new Error("Collage emptied too early");
      expect(new URL(first.src).searchParams.get("w")).toBe(before.length === 2 ? "320" : "640");
      fireEvent.error(first);
      expect(images()).toEqual(before);
      expect(first.getAttribute("src")).toBe(first.dataset.original);
      expect(first.hasAttribute("srcset")).toBe(false);
      fireEvent.error(first);
      expect(images()).toHaveLength(next);
      expect(images()).not.toContain(first);
      expect(images().map((img) => img.dataset.original)).toEqual(pictures.slice(index + 1, index + 1 + next));
      if (next) expect(images()[0]).toBe(before[1]);
    }
  });

  it("keeps a long name on one line with a separate delete action and full accessible labels", () => {
    const title = "A long name ".repeat(16).trim();
    render(<CanvasList initial={[{ ...recent, title }]} authority={authority} />);
    const link = screen.getByRole("link", { name: title });
    const button = screen.getByRole("button", { name: `Delete ${title}` });
    expect(within(link).getByTitle(title).classList.contains("truncate")).toBe(true);
    expect([link.id, link.getAttribute("aria-describedby")]).toEqual(["canvas-night", "meta-night"]);
    expect(button.closest("a")).toBeNull();
    expect(button.classList.contains("w-11") && button.classList.contains("ui-lg")).toBe(true);
  });

  it("creates canvas, renders dates/counts, and cancels delete with focus return", async () => {
    const req = vi.fn(async () => Response.json({ id: "new-id" }, { status: 201 }));
    vi.stubGlobal("fetch", req);
    render(<CanvasList initial={[]} authority={authority} />);
    fireEvent.change(screen.getByRole("textbox", { name: "Canvas title" }), { target: { value: " New " } });
    fireEvent.click(screen.getByRole("button", { name: "Create canvas" }));
    expect(req).toHaveBeenCalledWith("/api/canvases", expect.objectContaining({ method: "POST", body: '{"title":"New"}' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/canvas/new-id"));
    cleanup();

    render(<CanvasList initial={[recent, { ...older, makes: 1 }, { ...older, id: "empty", title: "Empty" }]} authority={authority} />);
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]?.textContent).toContain("Created Dec 18, 2026");
    expect(rows[0]?.textContent).toContain("2 makes");
    expect(rows[1]?.textContent).toContain("1 make");
    expect(rows[2]?.textContent).not.toContain("make");

    for (const action of ["Cancel", "Escape"] as const) {
      req.mockClear();
      const trigger = screen.getByRole("button", { name: "Delete Night Drive" });
      fireEvent.click(trigger);
      const cancel = within(screen.getByRole("dialog", { name: /Night Drive/ })).getByRole("button", { name: "Cancel" });
      expect(document.activeElement).toBe(cancel);
      // The agent pill hides itself under a dialog that says it is modal.
      expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
      expect(screen.getByRole("button", { name: "Delete canvas" }).classList.contains("ui-danger")).toBe(true);
      if (action === "Escape") fireEvent.keyDown(cancel, { key: "Escape" }); else fireEvent.click(cancel);
      await waitFor(() => expect(document.activeElement).toBe(trigger));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(req).not.toHaveBeenCalled();
    }
  });

  it("dedupes workspace delete, focuses next or title field on empty, handles errors & retry", async () => {
    let finish!: (response: Response) => void;
    const req = vi.fn(() => new Promise<Response>((r) => { finish = r; }));
    vi.stubGlobal("fetch", req);
    render(<CanvasList initial={[recent, older]} authority={{ ...authority, mode: "google" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Night Drive" }));
    const confirm = screen.getByRole("button", { name: "Delete canvas" });
    fireEvent.click(confirm); fireEvent.click(confirm); fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
    expect(req).toHaveBeenCalledTimes(1);
    expect(req).toHaveBeenCalledWith("/api/w/test/canvases/night", { method: "DELETE" });
    finish(Response.json({ deleted: recent.id }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("link", { name: older.title })));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ deleted: older.id })));
    render(<CanvasList initial={[older]} authority={authority} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Field Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Canvas title" })));
    expect(screen.getByText("Name a canvas to start.")).toBeTruthy();
    cleanup();

    for (const [status, msg] of [[403, "Only the workspace owner"], [404, "Canvas not found"], [500, "Could not delete canvas"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status })));
      render(<CanvasList initial={[recent]} authority={authority} />);
      fireEvent.click(screen.getByRole("button", { name: "Delete Night Drive" }));
      fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
      expect((await screen.findByRole("alert")).textContent).toContain(msg);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.getByRole("link", { name: recent.title })).toBeTruthy();
      cleanup();
    }

    const retryReq = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(Response.json({ deleted: older.id }));
    vi.stubGlobal("fetch", retryReq);
    render(<CanvasList initial={[recent, older]} authority={authority} />);
    fireEvent.click(screen.getByRole("button", { name: "Delete Field Notes" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Could not delete canvas");
    fireEvent.click(screen.getByRole("button", { name: "Delete canvas" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Canvas title" })));
    expect(screen.queryByRole("link", { name: older.title })).toBeNull();
  });
});

describe("card titles", () => {
  it("names the kind in the empty title, and labels a small card only when the label fits", () => {
    const doc = createCanvasDoc(), id = addCard(doc, { cardKind: "checklist", x: 0, y: 0 }, LOCAL), card = getCard(doc, id)!;
    const at = (zoom: number) => <CanvasCardNode doc={doc} card={card} zoom={zoom} selected={false} handles={false} edit={() => {}} onPointerDown={() => {}} onResizeDown={() => {}} />;
    const { rerender } = render(at(1)), body = () => screen.getByTestId("canvas-card-body").textContent;
    expect(screen.getByRole("textbox", { name: "Card title" }).getAttribute("placeholder")).toBe("Untitled checklist");
    rerender(at(100 / card.width)); expect(body()).toBe("Checklist");
    rerender(at(40 / card.width)); expect(body()).toBe("");
    expect(screen.getByRole("group", { name: "Checklist" })).toBeTruthy();
  });
});

describe("placeholder node, exploded parts & unknown future node kinds", () => {
  it("labels mock generated items as placeholder and real generated images without placeholder", async () => {
    const show = (itemId: string, provider: "mock" | "higgsfield") => {
      const doc = createCanvasDoc();
      const id = ops.placeItem(doc, { itemId, itemKind: "image", x: 0, y: 0, cache: { title: "A red chair", width: 400, height: 500 } }, LOCAL);
      const node = ops.listItemNodes(doc).find((n) => n.id === id) as CanvasItemNode;
      const item = { ...FIXTURES.image, id: itemId, provenance: { ...FIXTURES.image.provenance, generation: { jobId: "g_1", mode: "generate", provider, model: "m", prompt: "chair", sourceItemIds: [] } } };
      vi.stubGlobal("fetch", vi.fn(async () => Response.json({ item })));
      render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CanvasNode node={node} zoom={1} selected={false} onPointerDown={() => {}} onResizeDown={() => {}} onViewChange={() => {}} /></QueryClientProvider>);
      return node;
    };
    const mockNode = show("item-mock-1", "mock");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-placeholder-${mockNode.id}`).textContent).toBe("Placeholder"));
    expect(screen.queryByTestId(`canvas-node-missing-${mockNode.id}`)).toBeNull();
    cleanup();
    const realNode = show("item-real-1", "higgsfield");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-${realNode.id}`)).toBeTruthy());
    expect([screen.getByTestId(`canvas-node-caption-${realNode.id}`).textContent, screen.getByTestId(`canvas-node-${realNode.id}`).getAttribute("aria-label")]).toEqual(["A red chair", "Image: A red chair"]);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId(`canvas-node-placeholder-${realNode.id}`)).toBeNull();
  });

  it("resolves parts, plain captions, ratios, and renders exploded parts without parent cover", async () => {
    const asset = (label: string, path: string) => ({ label, role: "shot", kind: "image" as const, media: { root: "library" as const, path }, poster: null, width: 800, height: 600, durationS: null, sourceUrl: null, chapterStart: null, tags: [] });
    const kit = { ...FIXTURES["design-kit"], cover: { media: { root: "library", path: "packets/kits/x/cover.png" }, width: 1600, height: 1200 }, assets: [asset("Hero", "packets/kits/x/assets/hero.png"), asset("Detail", "packets/kits/x/assets/detail.png")], canvas: { ...FIXTURES["design-kit"].canvas, explodable: true, parts: ["palette", "typefaces[0]", "assets[0]", "assets[1]"] } } as StashItem;
    expect(resolvePart(kit, "palette")).toMatchObject({ kind: "palette", swatches: [{ hex: "#0A1224" }] });
    expect(resolvePart(kit, "typefaces[0]")).toMatchObject({ kind: "typeface", face: { name: "Geist" } });
    expect(resolvePart(kit, "assets[1]")).toMatchObject({ kind: "asset", src: expect.stringContaining("detail.png") });
    expect(resolvePart({ ...FIXTURES["site-template"], payload: { ...FIXTURES["site-template"].payload, prompt: "Build a hero" } } as StashItem, "prompt")).toEqual({ kind: "prompt", text: "Build a hero" });
    expect([resolvePart(kit, "assets[9]"), resolvePart(kit, "typefaces[3]"), resolvePart(kit, "prompt")]).toEqual([null, null, null]);

    const words = (item: StashItem | null, part: string) => partCaptionText(partCaption(item, part));
    expect(words(kit, "palette")).toBe("Palette");
    expect(words(kit, "assets[1]")).toBe("Asset 2 · shot");
    expect(words(null, "assets[0]")).toBe("Asset 1");
    expect(words(null, "prompt")).toBe("Prompt");
    for (const p of kit.canvas.parts) expect(words(kit, p)).not.toMatch(/\[\d+\]/);
    expect(partRatios(kit)).toEqual({ "assets[0]": 800 / 600, "assets[1]": 800 / 600 });

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => { await gate; return url === `/api/items/${kit.id}` ? Response.json({ item: kit }) : new Response("{}", { status: 404 }); }));
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: kit.id, itemKind: "design-kit", x: 0, y: 0, cache: { title: kit.title, width: 1600, height: 1200, cover: "/media/library/packets/kits/x/cover.png" } }, LOCAL);
    setItemParts(doc, id, kit.canvas.parts, LOCAL);
    const parts = ops.explode(doc, id, LOCAL, partRatios(kit));
    const box = doc.getMap<{ get(k: string): unknown }>("artboards").get(parts[2]!)!;
    expect((box.get("width") as number) / (box.get("height") as number)).toBeCloseTo(800 / 600, 1);
    expect(doc.getMap<{ get(k: string): unknown }>("artboards").get(parts[0]!)!.get("width")).toBe(320);

    renderHost(doc, { viewportSize: { width: 1600, height: 900 }, initialViewport: { x: 300, y: 450, zoom: 0.5 } });
    const node = (pid: string) => screen.getByTestId(`canvas-node-${pid}`);
    for (const pid of parts) {
      expect(node(pid).dataset.lod).toBe("card");
      expect(node(pid).querySelector('[data-part-body="pending"]')).toBeTruthy();
      expect(node(pid).querySelector('img[src*="cover.png"]')).toBeNull();
    }
    release();
    await waitFor(() => expect(parts.map((pid) => node(pid).querySelector("[data-part-body]")?.getAttribute("data-part-body"))).toEqual(["palette", "typeface", "asset", "asset"]));
    expect(node(parts[2]!).querySelector("img")?.getAttribute("src")).toContain("hero.png");
    expect(node(parts[3]!).querySelector("img")?.getAttribute("src")).toContain("detail.png");
    await waitFor(() => expect(screen.getByTestId(`canvas-node-caption-${parts[3]}`).textContent).toBe("Asset 2 · shot"));
    expect(node(id).querySelector("[data-part-body]")).toBeNull();
  });

  it("opens, lists layers, marquees and deletes around an unknown future node type without crashing", async () => {
    stubFetch();
    const doc = createCanvasDoc();
    const m = new Y.Map<unknown>();
    for (const [k, v] of Object.entries({ id: "fx1", type: "future-kind", name: "Later", orderIndex: "a0", parentId: null, left: 0, top: 0, width: 200, height: 120, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, rows: [{ a: 1 }] })) m.set(k, v);
    doc.getMap("artboards").set("fx1", m);
    const item = ops.placeItem(doc, { itemId: "i1", itemKind: "image", x: 300, y: 0, cache: { title: "Img", width: 100, height: 100 } }, LOCAL);
    const { host } = renderHost(doc, { viewportSize: { width: 1200, height: 800 }, initialViewport: { x: 600, y: 400, zoom: 1 } });
    expect(screen.getByTestId(`canvas-node-${item}`)).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-sidebar-toggle"));
    fireEvent.click(await screen.findByTestId("canvas-sidebar-tab-layers"));
    expect(screen.getByTestId("canvas-sidebar")).toBeTruthy();
    fireEvent.click(screen.getByTestId("canvas-sidebar-close"));
    fireEvent.pointerDown(host, { button: 0, clientX: 300, clientY: 200, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 1100, clientY: 600, pointerId: 1 });
    fireEvent.pointerUp(host, { pointerId: 1 });
    fireEvent.keyDown(host, { key: "Delete" });
    expect(doc.getMap("artboards").has(item)).toBe(false);
    expect(doc.getMap("artboards").has("fx1")).toBe(true);
  });
});
