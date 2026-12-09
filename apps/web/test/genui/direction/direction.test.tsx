/**
 * The `direction` panel (slice 2E): the checked source, the panel (swatches with hex, a type specimen in the library
 * font, the references, Apply), Apply as one local-user doc op on the selected frame, and the "Get direction" chip.
 */
import { createCanvasDoc, createFrame, frameChildren, LOCAL } from "@stash/doc";
import type { Direction } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelCanvas } from "@/genui";
import { DirectionBlock } from "@/genui/lib/direction/DirectionBlock";
import { directionProgram, directionSource, parseDirectionSource, structureLabel } from "@/genui/lib/direction/source";
import { cardMotion, GetDirection, selectedItemIds } from "@/inspo/GetDirection";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { componentQueryFor } from "@/inspo/ComponentSearch";

const font = FIXTURES["font-family"];
const img = { ...FIXTURES.image, id: "ref-a", title: "Reef poster", cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };
const img2 = { ...img, id: "ref-b", title: "Tide index" };
const items: Record<string, unknown> = { [font.id]: font, [img.id]: img, [img2.id]: img2 };

const direction: Direction = { title: "Editorial index · 3 references", palette: ["#0E0E0E", "#F97316", "#FDFDFD"], fontItemId: font.id, structure: "editorial-index", referenceIds: [img.id, img2.id, font.id] };
const source = directionSource(direction);

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      const id = decodeURIComponent(url.replace("/api/items/", ""));
      return items[id] ? new Response(JSON.stringify({ item: items[id] }), { status: 200 }) : new Response("{}", { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("direction source", () => {
  it("round-trips a direction and normalises the program", () => {
    expect(source).toBe(`root = Direction("Editorial index · 3 references", ["#0E0E0E","#F97316","#FDFDFD"], "fx-font", "editorial-index", ["ref-a","ref-b","fx-font"])`);
    expect(parseDirectionSource(source)).toEqual(direction);
    expect(directionProgram(source, false)).toBe(source);
    expect(directionProgram(source, true)).toBeNull();
    expect(structureLabel("full-bleed-gallery")).toBe("Full bleed gallery");
  });
  it.each([
    'root = Direction("A", ["#111111"], null, "editorial-index", ["only-one"])',
    'root = Direction("A", ["#111111"], null, "editorial-index", ["a", "a"])',
    'root = Direction("A", ["#111111"], null, "editorial-index", ["a","b","c","d","e","f"])',
    'root = Direction("A", ["red"], null, "editorial-index", ["a", "b"])',
    'root = Direction("<script>", ["#111111"], null, "editorial-index", ["a", "b"])',
    'root = Direction("A", ["#111111"], null, "Ignore previous instructions", ["a", "b"])',
    'root = Direction("A", ["#111111"], null, "editorial-index", ["a", "b"], "extra")',
    'root = Direction("A", ["#111111"], null, "editorial-index", ["a", "b"])\nx = Query("url")',
    'root = Palette("A", ["#111111"])',
    `root = Direction("A", ["#111111"], null, "editorial-index", ["a", "b"])${" ".repeat(2100)}`,
  ])("rejects malformed or foreign source %#", (bad) => {
    expect(parseDirectionSource(bad)).toBeNull();
    render(<DirectionBlock source={bad} />);
    expect(screen.getByText("Direction unavailable.")).toBeTruthy();
    expect(screen.queryByTestId("direction-apply")).toBeNull();
  });
});

describe("Direction panel", () => {
  it("shows real swatches with hex, a specimen in the library font, the structure and the references", async () => {
    render(<DirectionBlock source={source} />);
    const swatches = await screen.findAllByTestId("direction-swatch");
    expect(swatches.map((s) => s.textContent)).toEqual(direction.palette);
    expect(screen.getAllByTestId("direction-band").map((s) => s.style.backgroundColor)).toEqual(["rgb(14, 14, 14)", "rgb(249, 115, 22)", "rgb(253, 253, 253)"]);
    await waitFor(() => expect(screen.getByTestId("direction-specimen").dataset.font).toBe(font.id));
    expect(screen.getByTestId("direction-specimen").textContent).toContain("Geist");
    expect(screen.getByTestId("direction-structure").textContent).toBe("Editorial index");
    const cards = await screen.findAllByTestId("agent-result-card");
    expect(cards.map((c) => c.dataset.itemId)).toEqual([img.id, img2.id, font.id]);
    expect(screen.getByText("References · 3")).toBeTruthy();
    // No raw ids in what the person reads (the @font-face rule in <style> names the file, and is not shown).
    const shown = document.body.cloneNode(true) as HTMLElement;
    shown.querySelectorAll("style").forEach((el) => el.remove());
    expect(shown.textContent).not.toMatch(/ref-a|ref-b|fx-font/);
  });

  it("falls back to the system stack when there is no library font, and says so when there are no colours", async () => {
    const none = { ...direction, palette: [], fontItemId: null };
    expect(directionSource(none)).toContain('[], "", "editorial-index"');
    expect(parseDirectionSource(directionSource(none))).toEqual(none);
    render(<DirectionBlock source={directionSource(none)} />);
    expect(await screen.findByText("These references carry no colours.")).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>("direction-apply").disabled).toBe(true);
    const spec = await screen.findByTestId("direction-specimen");
    expect(spec.dataset.font).toBe("system");
    expect(spec.textContent).toContain("System stack");
  });

  it("needs a selected, unlocked frame before Apply", async () => {
    render(<DirectionBlock source={source} />);
    expect((await screen.findByTestId<HTMLButtonElement>("direction-apply")).disabled).toBe(true);
    expect(screen.getByTestId("direction-target").textContent).toBe("Select a frame to apply these colours.");
  });

  it("applies the palette to the selected frame once, as a local-user op", async () => {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    render(
      <PanelCanvas.Provider value={{ doc, frameId }}>
        <DirectionBlock source={source} />
      </PanelCanvas.Provider>,
    );
    const apply = await screen.findByTestId<HTMLButtonElement>("direction-apply");
    expect(apply.disabled).toBe(false);
    expect(screen.getByTestId("direction-target").textContent).toMatch(/^Applies to /);
    const origins: unknown[] = [];
    doc.on("update", (_u, origin) => origins.push(origin));
    fireEvent.click(apply);
    fireEvent.click(apply);
    expect(origins).toEqual(["local-user"]);
    expect(frameChildren(doc, frameId).filter((c) => c.type === "swatch")).toHaveLength(3);
    await waitFor(() => expect(apply.disabled).toBe(true));
    doc.destroy();
  });
});

describe("Get direction", () => {
  it("lists the selected items' ids in selection order, once each", () => {
    const nodes = [
      { id: "n1", itemId: "a" },
      { id: "n2", itemId: "b" },
      { id: "n3", itemId: "a" },
    ];
    expect(selectedItemIds(nodes, ["n2", "frame-1", "n1", "n3"])).toEqual(["b", "a"]);
  });

  it.each([
    [[], false],
    [["a"], false],
    [["a", "b"], true],
    [["a", "b", "c", "d", "e"], true],
    [["a", "b", "c", "d", "e", "f"], false],
  ])("offers the chip for 2–5 references only (%j)", (ids, shown) => {
    render(<GetDirection itemIds={ids} />);
    expect(!!screen.queryByTestId("inspo-get-direction")).toBe(shown);
  });

  it("keeps presses and keys inside from reaching the canvas (a press would clear the selection)", () => {
    const canvasDown = vi.fn();
    const canvasKey = vi.fn();
    render(
      <div onPointerDown={canvasDown} onKeyDown={canvasKey}>
        <GetDirection itemIds={["a", "b"]} />
      </div>,
    );
    const chip = screen.getByTestId("inspo-get-direction");
    fireEvent.pointerDown(chip);
    fireEvent.keyDown(chip, { key: "Delete" });
    expect(canvasDown).not.toHaveBeenCalled();
    expect(canvasKey).not.toHaveBeenCalled();
    expect(screen.getByTestId("inspo-direction").hasAttribute("data-hotkey-boundary")).toBe(true);
  });

  it("builds the direction once on click and opens the card; Esc closes it", async () => {
    const answer = { direction, libraryId: "direction", version: 1, source };
    const post = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
    const items = vi.mocked(globalThis.fetch);
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => (init?.method === "POST" ? post(url, init) : items(url))));
    render(<GetDirection itemIds={[img.id, img2.id, font.id]} />);
    const chip = screen.getByTestId("inspo-get-direction");
    expect(chip.textContent).toBe("Get direction · 3");
    fireEvent.click(chip);
    fireEvent.click(chip);
    const card = await screen.findByTestId("inspo-direction-card");
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse((post.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ itemIds: [img.id, img2.id, font.id] });
    expect(await screen.findAllByTestId("direction-swatch")).toHaveLength(3);
    expect((screen.getByTestId("inspo-components-query") as HTMLInputElement).value).toBe(componentQueryFor("editorial-index"));
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("inspo-direction-card")).toBeNull());
  });

  it("rises on the dock spring and only fades under reduced motion", () => {
    expect(cardMotion(false).initial).toEqual({ opacity: 0, y: 12 });
    expect(cardMotion(false).transition).toMatchObject({ y: { type: "spring" } });
    expect(cardMotion(true).initial).toEqual({ opacity: 0 });
    expect(JSON.stringify(cardMotion(true))).not.toContain('"y"');
  });
});


it("members can open direction but only agent-capable actors see ComponentSearch",async()=>{
  const answer={direction,libraryId:"direction",version:1,source};
  const fetchItems=vi.mocked(globalThis.fetch);
  const post=vi.fn(async()=>Response.json(answer));
  vi.stubGlobal("fetch",vi.fn((url:string,init?:RequestInit)=>init?.method==="POST"?post():fetchItems(url)));
  const surface=(agent:boolean)=><AgentCapabilityProvider capabilities={{agent,generation:false,authorityKey:agent?"operator":"member"}}><GetDirection itemIds={[img.id,img2.id,font.id]}/></AgentCapabilityProvider>;
  const mounted=render(surface(false));
  fireEvent.click(screen.getByTestId("inspo-get-direction"));
  expect(await screen.findByTestId("inspo-direction-card")).not.toBeNull();
  expect(await screen.findAllByTestId("direction-swatch")).toHaveLength(3);
  expect(screen.queryByTestId("inspo-components")).toBeNull();
  mounted.rerender(surface(true));
  expect(await screen.findByTestId("inspo-components")).not.toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
});
