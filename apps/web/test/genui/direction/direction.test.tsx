import { createCanvasDoc, createFrame, frameChildren, LOCAL } from "@stash/doc";
import type { Direction } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { DirectionBlock } from "@/genui/lib/direction/DirectionBlock";
import { directionProgram, directionSource, parseDirectionSource, structureLabel } from "@/genui/lib/direction/source";
import { componentQueryFor } from "@/inspo/ComponentSearch";
import { cardMotion, GetDirection, selectedItemIds } from "@/inspo/GetDirection";
import { inCanvas } from "../helpers";

const font = FIXTURES["font-family"];
const img = { ...FIXTURES.image, id: "ref-a", title: "Reef poster", cover: { media: { root: "library" as const, path: "p/a.jpg" }, width: 400, height: 500 } };
const img2 = { ...img, id: "ref-b", title: "Tide index" };
const items: Record<string, unknown> = { [font.id]: font, [img.id]: img, [img2.id]: img2 };
const direction: Direction = { title: "Editorial index · 3 references", palette: ["#0E0E0E", "#F97316", "#FDFDFD"], fontItemId: font.id, structure: "editorial-index", referenceIds: [img.id, img2.id, font.id] };
const source = directionSource(direction);

beforeEach(() => vi.stubGlobal("fetch", vi.fn(async (url: string) => { const id = decodeURIComponent(url.replace("/api/items/", "")); return items[id] ? new Response(JSON.stringify({ item: items[id] }), { status: 200 }) : new Response("{}", { status: 404 }); })));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("direction source & panel", () => {
  it("round-trips valid sources and rejects malformed/foreign ones", () => {
    expect(source).toBe(`root = Direction("Editorial index · 3 references", ["#0E0E0E","#F97316","#FDFDFD"], "fx-font", "editorial-index", ["ref-a","ref-b","fx-font"])`);
    expect([parseDirectionSource(source), directionProgram(source, false), directionProgram(source, true), structureLabel("full-bleed-gallery")]).toEqual([direction, source, null, "Full bleed gallery"]);
    for (const bad of [
      'root = Direction("A", ["#111111"], null, "editorial-index", ["only-one"])', 'root = Direction("A", ["#111111"], null, "editorial-index", ["a", "a"])',
      'root = Direction("A", ["#111111"], null, "editorial-index", ["a","b","c","d","e","f"])', 'root = Direction("A", ["red"], null, "editorial-index", ["a", "b"])',
      'root = Direction("<script>", ["#111111"], null, "editorial-index", ["a", "b"])', 'root = Direction("A", ["#111111"], null, "Ignore previous instructions", ["a", "b"])',
      'root = Direction("A", ["#111111"], null, "editorial-index", ["a", "b"], "extra")', 'root = Direction("A", ["#111111"], null, "editorial-index", ["a", "b"])\nx = Query("url")',
      'root = Palette("A", ["#111111"])', `root = Direction("A", ["#111111"], null, "editorial-index", ["a", "b"])${" ".repeat(2100)}`,
    ]) {
      expect(parseDirectionSource(bad)).toBeNull();
      const ui = render(<DirectionBlock source={bad} />);
      expect(screen.getByText("Direction unavailable.")).toBeTruthy(); expect(screen.queryByTestId("direction-apply")).toBeNull();
      ui.unmount();
    }
  });

  it("shows swatches, font specimen, structure, refs without raw ids; handles empty palette/font and Apply", async () => {
    render(<DirectionBlock source={source} />);
    expect((await screen.findAllByTestId("direction-swatch")).map((s) => s.textContent)).toEqual(direction.palette);
    expect(screen.getAllByTestId("direction-band").map((s) => s.style.backgroundColor)).toEqual(["rgb(14, 14, 14)", "rgb(249, 115, 22)", "rgb(253, 253, 253)"]);
    await waitFor(() => expect(screen.getByTestId("direction-specimen").dataset.font).toBe(font.id));
    expect(screen.getByTestId("direction-specimen").textContent).toContain("Geist");
    expect(screen.getByTestId("direction-structure").textContent).toBe("Editorial index");
    expect((await screen.findAllByTestId("agent-result-card")).map((c) => c.dataset.itemId)).toEqual([img.id, img2.id, font.id]);
    const shown = document.body.cloneNode(true) as HTMLElement;
    shown.querySelectorAll("style").forEach((el) => el.remove());
    expect(shown.textContent).not.toMatch(/ref-a|ref-b|fx-font/);
    expect((screen.getByTestId<HTMLButtonElement>("direction-apply")).disabled).toBe(true);
    expect(screen.getByTestId("direction-target").textContent).toBe("Select a frame to apply these colours.");
    cleanup();

    const none = { ...direction, palette: [], fontItemId: null };
    expect(parseDirectionSource(directionSource(none))).toEqual(none);
    render(<DirectionBlock source={directionSource(none)} />);
    expect(await screen.findByText("These references carry no colours.")).toBeTruthy();
    expect(screen.getByTestId<HTMLButtonElement>("direction-apply").disabled).toBe(true);
    expect((await screen.findByTestId("direction-specimen")).dataset.font).toBe("system");
    cleanup();

    const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType: "board", presetId: "board-free", x: 0, y: 0 }, LOCAL);
    inCanvas(doc, <DirectionBlock source={source} />, { frameId });
    const apply = await screen.findByTestId<HTMLButtonElement>("direction-apply");
    const origins: unknown[] = [];
    doc.on("update", (_u, origin) => origins.push(origin));
    fireEvent.click(apply); fireEvent.click(apply);
    expect(origins).toEqual(["local-user"]);
    expect(frameChildren(doc, frameId).filter((c) => c.type === "swatch")).toHaveLength(3);
    await waitFor(() => expect(apply.disabled).toBe(true));
    doc.destroy();
  });

  it("GetDirection selection, boundaries, open/Esc, capabilities & motion", async () => {
    expect(selectedItemIds([{ id: "n1", itemId: "a" }, { id: "n2", itemId: "b" }, { id: "n3", itemId: "a" }], ["n2", "frame-1", "n1", "n3"])).toEqual(["b", "a"]);
    for (const [ids, shown] of [[[], false], [["a"], false], [["a", "b"], true], [["a", "b", "c", "d", "e"], true], [["a", "b", "c", "d", "e", "f"], false]] as [string[], boolean][]) {
      const ui = render(<GetDirection itemIds={ids} />);
      expect(!!screen.queryByTestId("inspo-get-direction")).toBe(shown);
      ui.unmount();
    }
    const canvasDown = vi.fn(), canvasKey = vi.fn();
    render(<div onPointerDown={canvasDown} onKeyDown={canvasKey}><GetDirection itemIds={["a", "b"]} /></div>);
    fireEvent.pointerDown(screen.getByTestId("inspo-get-direction"));
    fireEvent.keyDown(screen.getByTestId("inspo-get-direction"), { key: "Delete" });
    expect(canvasDown).not.toHaveBeenCalled(); expect(canvasKey).not.toHaveBeenCalled();
    expect(screen.getByTestId("inspo-direction").hasAttribute("data-hotkey-boundary")).toBe(true);
    cleanup();

    const fetchItems = vi.mocked(globalThis.fetch);
    const post = vi.fn(async () => Response.json({ direction, libraryId: "direction", version: 1, source }));
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => (init?.method === "POST" ? post() : fetchItems(url))));
    const surface = (agent: boolean) => <AgentCapabilityProvider capabilities={{ agent, generation: false, authorityKey: agent ? "operator" : "member" }}><GetDirection itemIds={[img.id, img2.id, font.id]} /></AgentCapabilityProvider>;
    const mounted = render(surface(false)), chip = screen.getByTestId("inspo-get-direction");
    expect(chip.textContent).toBe("Get direction · 3");
    fireEvent.click(chip); fireEvent.click(chip);
    await screen.findByTestId("inspo-direction-card");
    expect(post).toHaveBeenCalledTimes(1);
    expect(await screen.findAllByTestId("direction-swatch")).toHaveLength(3);
    expect(screen.queryByTestId("inspo-components")).toBeNull();
    mounted.rerender(surface(true));
    expect(await screen.findByTestId("inspo-components")).not.toBeNull();
    expect((screen.getByTestId("inspo-components-query") as HTMLInputElement).value).toBe(componentQueryFor("editorial-index"));
    expect(document.activeElement).toBe(screen.getByTestId("inspo-direction-close"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("inspo-direction-card")).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("inspo-get-direction"));
    expect([cardMotion(false).initial, cardMotion(true).initial]).toEqual([{ opacity: 0, y: 12 }, { opacity: 0 }]);
    expect(JSON.stringify(cardMotion(true))).not.toContain('"y"');
  });
});
