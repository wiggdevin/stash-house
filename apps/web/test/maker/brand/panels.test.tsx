/** Brand-kit and ad panels: empty states, build and compose on the frame, edits, Escape, accessible names. */
import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, getFrame, setLocked } from "@stash/doc";
import { deriveBrandKit } from "@stash/maker/brand";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MakeActions } from "@/maker/MakeActions";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { Panel as BrandPanel } from "@/maker/panels/brand-kit";
import { addPick, clearPicks } from "@/maker/picks";
import { mockFetch, type Call } from "./helpers";
import { mockMakes } from "../campaign/helpers";

const CANVAS = "c-brand";
/** A make a build stored a kit on (a make that was never built, spec null, cannot be saved over). */
const kitMake = (id: string, rev: number) => {
  const now = new Date().toISOString();
  const spec = deriveBrandKit({ name: "Kit", sources: [] }).spec;
  return { id, canvasId: CANVAS, frameId: "f", makeType: "brand-kit", title: "Kit", status: "draft", itemId: null, rev, outputs: [], madeFrom: [], spec, createdAt: now, updatedAt: now };
};

afterEach(() => {
  cleanup();
  clearPicks(CANVAS);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Every button, input and select has a test id and an accessible name. */
function expectNamed(root: HTMLElement) {
  for (const el of root.querySelectorAll("button, input, select, textarea")) {
    expect(el.getAttribute("data-testid"), el.outerHTML.slice(0, 120)).toBeTruthy();
    const named = el.getAttribute("aria-label") || el.closest("label")?.textContent?.trim() || el.textContent?.trim();
    expect(named, el.outerHTML.slice(0, 120)).toBeTruthy();
  }
}

function setup(makeType: "brand-kit" | "ad", presetId: string) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType, presetId, x: 0, y: 0 }, LOCAL);
  const frame = () => getFrame(doc, frameId)!;
  return { doc, frameId, frame };
}

describe("brand-kit panel", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = mockFetch();
  });

  it("shows the empty state without picks and builds a neutral kit", async () => {
    const { doc, frameId, frame } = setup("brand-kit", "brand-page");
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    expect(screen.getByTestId("brand-empty")).toBeTruthy();
    expectNamed(screen.getByTestId("maker-panel-brand-kit"));
    expect(screen.getByTestId("maker-panel-brand-kit").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.click(screen.getByTestId("brand-build"));
    await waitFor(() => expect(screen.getByTestId("brand-palette")).toBeTruthy());
    expect(frameChildren(doc, frameId).some((n) => n.name === "brand.title")).toBe(true);
    // This build answers 501 for POST /api/makes: the panel says so and keeps the downloads.
    expect(screen.getByTestId("brand-make-note").textContent).toMatch(/not on this build/);
    expect((screen.getByTestId("brand-save") as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some((c) => c.method === "POST" && c.url === "/api/makes")).toBe(true);
  });

  it("builds from picks, then a palette edit re-lays out the frame", async () => {
    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    addPick(CANVAS, { itemId: "fx-logo", part: null, role: "component" });
    const { doc, frameId, frame } = setup("brand-kit", "brand-page");
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    await waitFor(() => expect(screen.getByTestId("brand-pick-fx-photo").textContent).toBe("Dune photo"));
    expect(screen.getByTestId("brand-pick-fx-logo").getAttribute("data-role")).toBe("component");
    fireEvent.change(screen.getByTestId("brand-name"), { target: { value: "Dune" } });
    fireEvent.click(screen.getByTestId("brand-build"));
    await waitFor(() => expect(screen.getByTestId("brand-swatch-0")).toBeTruthy());
    const nodes = frameChildren(doc, frameId);
    expect(nodes.find((n) => n.name === "brand.title" && n.type === "text")).toMatchObject({ text: "Dune" });
    expect(nodes.some((n) => n.name === "brand.asset.0" && n.type === "layer")).toBe(true);
    expect(screen.getByTestId("brand-swatch-aa").textContent).toMatch(/:1/);

    fireEvent.click(screen.getByTestId("brand-swatch-1"));
    fireEvent.change(screen.getByTestId("brand-swatch-hex"), { target: { value: "#ff0055" } });
    await waitFor(() => expect(frameChildren(doc, frameId).some((n) => n.type === "swatch" && n.hex === "#ff0055")).toBe(true));
    // #180: the name box can be emptied while typing; a blur restores the saved name.
    const nameBox = screen.getByTestId("brand-swatch-name") as HTMLInputElement;
    const saved = nameBox.value;
    fireEvent.change(nameBox, { target: { value: "" } });
    expect(nameBox.value).toBe("");
    fireEvent.blur(nameBox);
    expect(nameBox.value).toBe(saved);
    expectNamed(screen.getByTestId("maker-panel-brand-kit"));
  });

  it("collapses on Escape", async () => {
    const { doc, frameId, frame } = setup("brand-kit", "brand-page");
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    const name = screen.getByTestId("brand-name");
    name.focus();
    fireEvent.keyDown(name, { key: "Escape" });
    expect(screen.getByTestId("maker-panel-brand-kit-toggle").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByTestId("maker-panel-brand-kit-toggle"));
    expect(screen.getByTestId("maker-panel-brand-kit-toggle").getAttribute("aria-expanded")).toBe("true");
  });

  it("saves to the make when the frame has one, and reports a stale edit", async () => {
    const makeId = `m_${"a".repeat(32)}`;
    let writes = 0;
    calls = mockFetch((c) => {
      // The panel reads the make it opens on: its rev guards the first save (audit 2026-12-15).
      if (c.method === "GET" && c.url === `/api/makes/${makeId}`) return Response.json({ make: kitMake(makeId, 2) });
      if (c.url !== `/api/makes/${makeId}/brand-kit`) return null;
      writes += 1;
      return writes === 1
        ? Response.json({ makeId, rev: 3, outputs: [{ kind: "design-md", url: "/media/store/makes/x/DESIGN.md", bytes: 2048 }, { kind: "tokens-css", url: "/media/store/makes/x/tokens.css", bytes: 900 }] })
        : Response.json({ error: "stale", rev: 4 }, { status: 409 });
    });
    const { doc, frameId, frame } = setup("brand-kit", "brand-page");
    // A kit already on the frame (built earlier), and a make linked.
    const { layoutKit } = await import("@/maker/brand/use-brand-kit");
    const { deriveBrandKit } = await import("@stash/maker/brand");
    layoutKit(doc, frameId, deriveBrandKit({ name: "Saved kit", sources: [], palette: ["#ffffff", "#111111", "#3355ff"] }).spec);
    const { setFrameMake } = await import("@stash/doc");
    setFrameMake(doc, frameId, makeId, LOCAL);
    render(<BrandPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    expect(screen.getByTestId("maker-panel-brand-kit").textContent).toContain("Saved kit");
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-saved").textContent).toContain("DESIGN.md"));
    expect(calls.find((c) => c.url.endsWith("/brand-kit"))!.body).toMatchObject({ action: "write", spec: { name: "Saved kit" }, expectRev: 2 });
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/changed somewhere else/));
  });

  it("blocks Save to Made until the edited kit is saved to the make", async () => {
    const makeId = `m_${"b".repeat(32)}`;
    let writes = 0;
    calls = mockFetch((c) => {
      if (c.method === "GET" && c.url === `/api/makes/${makeId}`) return Response.json({ make: kitMake(makeId, 1) });
      if (c.url !== `/api/makes/${makeId}/brand-kit`) return null;
      writes += 1;
      return writes === 1
        ? Response.json({ error: "write failed" }, { status: 500 })
        : Response.json({ makeId, rev: 2, outputs: [] });
    });
    const { doc, frameId, frame } = setup("brand-kit", "brand-page");
    const { layoutKit } = await import("@/maker/brand/use-brand-kit");
    const { deriveBrandKit } = await import("@stash/maker/brand");
    const { setFrameMake } = await import("@stash/doc");
    layoutKit(doc, frameId, deriveBrandKit({ name: "Edited kit", sources: [] }).spec);
    setFrameMake(doc, frameId, makeId, LOCAL);
    const qc = new QueryClient();
    const inspector = () => <QueryClientProvider client={qc}>
      <BrandPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />
      <MakeActions canvasId={CANVAS} doc={doc} frame={frame()} />
    </QueryClientProvider>;
    const { rerender } = render(inspector());
    const madeButton = () => screen.getByTestId("make-save") as HTMLButtonElement;
    expect(madeButton().disabled).toBe(false);
    fireEvent.change(screen.getByTestId("brand-swatch-hex"), { target: { value: "#ff0055" } });
    await waitFor(() => expect(frameChildren(doc, frameId).some((n) => n.type === "swatch" && n.hex === "#ff0055")).toBe(true));
    expect(madeButton().disabled).toBe(true);
    expect(screen.getByTestId("make-save-waits").textContent).toBe("Use Save to make before saving this kit to Made.");
    fireEvent.click(madeButton());
    expect(calls.some((c) => c.url.endsWith("/save"))).toBe(false);
    rerender(null);
    rerender(inspector());
    expect(madeButton().disabled).toBe(true);
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toContain("write failed"));
    expect(madeButton().disabled).toBe(true);
    fireEvent.click(screen.getByTestId("brand-save"));
    await waitFor(() => expect(madeButton().disabled).toBe(false));
    expect(calls.filter((c) => c.url.endsWith("/brand-kit")).at(-1)?.body).toMatchObject({
      action: "write", spec: { palette: expect.arrayContaining([expect.objectContaining({ hex: "#ff0055" })]) },
    });
  });
});

describe("ad panel", () => {
  let calls: Call[];
  beforeEach(() => {
    calls = mockFetch();
  });

  it("shows the empty state and needs a headline", () => {
    const { doc, frameId, frame } = setup("ad", "ad-square");
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    expect(screen.getByTestId("ad-empty")).toBeTruthy();
    expect((screen.getByTestId("ad-compose") as HTMLButtonElement).disabled).toBe(true);
    // Media layouts wait for a Background pick.
    expect((screen.getByTestId("ad-template-overlay") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("ad-template-poster").getAttribute("aria-checked")).toBe("true");
    expectNamed(screen.getByTestId("maker-panel-ad"));
  });

  it("composes from picks, then a layout switch recomposes in place", async () => {
    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    addPick(CANVAS, { itemId: "fx-logo", part: null, role: "component" });
    const { doc, frameId, frame } = setup("ad", "ad-portrait");
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    expect(screen.getByTestId("ad-bg-fx-photo").getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.change(screen.getByTestId("ad-cta"), { target: { value: "Shop now" } });
    fireEvent.click(screen.getByTestId("ad-compose"));
    await waitFor(() => expect(frameChildren(doc, frameId).some((n) => n.name === "ad.headline")).toBe(true));
    const names = () => frameChildren(doc, frameId).map((n) => n.name).sort();
    expect(names()).toEqual(expect.arrayContaining(["ad.background", "ad.scrim", "ad.cta", "ad.cta.pill", "ad.component.0"]));
    expect(screen.getByTestId("ad-template-overlay").getAttribute("aria-checked")).toBe("true");
    expect(screen.getByTestId("ad-compose").textContent).toBe("Update ad");

    fireEvent.click(screen.getByTestId("ad-template-inset"));
    await waitFor(() => expect(screen.getByTestId("ad-template-inset").getAttribute("aria-checked")).toBe("true"));
    await waitFor(() => expect(names()).not.toContain("ad.scrim"));
    expect(names().filter((n) => n === "ad.headline")).toHaveLength(1);

    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Louder" } });
    expect(screen.getByTestId("ad-dirty")).toBeTruthy();
    expect(calls.filter((c) => c.url === "/api/makes")).toHaveLength(1);
    expectNamed(screen.getByTestId("maker-panel-ad"));
  });

  it("refuses to compose on a locked frame: no make, no request, no layers (audit 2026-12-15)", async () => {
    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    const { doc, frameId, frame } = setup("ad", "ad-square");
    setLocked(doc, [frameId], true, LOCAL);
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    const before = calls.length;
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(screen.getByTestId("ad-error").textContent).toContain("The frame is locked"));
    expect(calls.slice(before).filter((c) => c.method === "POST")).toHaveLength(0);
    expect(frameChildren(doc, frameId)).toHaveLength(0);
    expect(getFrame(doc, frameId)!.makeId).toBeNull();
  });

  it("refuses to compose on a full frame before any request: no make, no stored spec, no layers (review 2026-12-15)", async () => {
    const calls = mockMakes();
    const { doc, frameId, frame } = setup("ad", "ad-square");
    for (let i = 0; i < 398; i++) addText(doc, { frameId, text: `t${i}`, x: 0, y: 0, width: 10, height: 10 }, LOCAL);
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    fireEvent.change(screen.getByTestId("ad-cta"), { target: { value: "Shop now" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(screen.getByTestId("ad-error").textContent).toMatch(/the most is 400/));
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(getFrame(doc, frameId)!.makeId).toBeNull();
    expect(frameChildren(doc, frameId)).toHaveLength(398);
  });

  it("a small ad still composes on a frame near the cap (review 2026-12-15)", async () => {
    mockMakes();
    const { doc, frameId, frame } = setup("ad", "ad-square");
    for (let i = 0; i < 395; i++) addText(doc, { frameId, text: `t${i}`, x: 0, y: 0, width: 10, height: 10 }, LOCAL);
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(frameChildren(doc, frameId).some((n) => n.name === "ad.headline")).toBe(true));
    expect(screen.queryByTestId("ad-error")).toBeNull();
  });

  it("with a make: plans without storing, stores the spec once it fits, then draws (review 2026-12-15)", async () => {
    const calls = mockMakes();
    const { doc, frameId, frame } = setup("ad", "ad-square");
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(frameChildren(doc, frameId).some((n) => n.name === "ad.headline")).toBe(true));
    expect(calls.filter((c) => c.url === "/api/makes/ad-specs")).toHaveLength(1);
    expect(getFrame(doc, frameId)!.makeId).toMatch(/^m_/);
  });

  it("a peer locks the frame during the compose request: no stored spec, no make link, no layers (review 2026-12-15)", async () => {
    const { doc, frameId, frame } = setup("ad", "ad-square");
    const calls = mockMakes({ failFor: () => (setLocked(doc, [frameId], true, LOCAL), null) });
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Quiet light" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(screen.getByTestId("ad-error").textContent).toMatch(/locked/i));
    expect(calls.find((c) => /\/brand-kit$/.test(c.url))?.body).toMatchObject({ action: "compose-ad", persist: false });
    expect(calls.filter((c) => c.url === "/api/makes/ad-specs")).toHaveLength(0);
    expect(getFrame(doc, frameId)!.makeId).toBeNull();
    expect(frameChildren(doc, frameId)).toHaveLength(0);
  });

  it("takes colours from a brand-kit frame on the canvas", async () => {
    const { doc, frameId, frame } = setup("ad", "ad-square");
    const kitFrame = createFrame(doc, { makeType: "brand-kit", presetId: "brand-page", x: 3000, y: 0 }, LOCAL);
    const { layoutKit } = await import("@/maker/brand/use-brand-kit");
    const { deriveBrandKit } = await import("@stash/maker/brand");
    layoutKit(doc, kitFrame, deriveBrandKit({ name: "Ocean", sources: [], palette: ["#f2f6f8", "#0b2533", "#ff6a3d"] }).spec);
    render(<AdPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} />);
    expect((screen.getByTestId("ad-colors") as HTMLSelectElement).value).toBe(`kit:${kitFrame}`);
    fireEvent.change(screen.getByTestId("ad-headline"), { target: { value: "Ocean days" } });
    await act(async () => fireEvent.click(screen.getByTestId("ad-compose")));
    await waitFor(() => expect(frameChildren(doc, frameId).some((n) => n.name === "ad.headline")).toBe(true));
    expect(getFrame(doc, frameId)!.background?.toLowerCase()).toBe("#f2f6f8");
  });
});
