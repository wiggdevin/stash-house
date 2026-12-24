import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, getFrame, setFrameMake, setLocked } from "@stash/doc";
import { brandKitPlan, deriveBrandKit } from "@stash/maker/brand";
import { BrandKitSpecSchema, type BrandKitSpec } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MakeActions } from "@/maker/MakeActions";
import { layoutKit } from "@/maker/brand/use-brand-kit";
import { Panel as AdPanel } from "@/maker/panels/ad";
import { Panel as BrandPanel } from "@/maker/panels/brand-kit";
import { addPick, clearPicks } from "@/maker/picks";
import { mockMakes } from "../campaign/helpers";
import { mockFetch, type Call } from "./helpers";

const CANVAS = "c-brand", now = new Date().toISOString();
const makeRow = (id: string, frameId: string, rev: number, spec: unknown) => ({
  id, canvasId: CANVAS, frameId, makeType: "brand-kit", title: "Kit", status: "draft", itemId: null, rev, outputs: [], madeFrom: [], spec, createdAt: now, updatedAt: now,
});
const storedKit = (): BrandKitSpec => {
  const base = deriveBrandKit({ name: "Ten assets", sources: [], palette: ["#ffffff", "#111111", "#3355ff"] }).spec;
  return BrandKitSpecSchema.parse({
    ...base,
    typefaces: [...base.typefaces.filter((t) => t.role !== "mono"), { role: "mono", family: "JetBrains Mono", fontItemId: null, weights: [400] }],
    assets: Array.from({ length: 10 }, (_, i) => ({
      itemId: `fx-a${i}`, part: null, role: i < 4 ? "logo" : "component", itemKind: "image", title: `Asset ${i}`,
      media: { root: "library", path: "fixtures/cover.jpg" }, mediaKind: "image", width: 1200, height: 800,
    })),
    sourceItemIds: ["fx-photo"],
  });
};
const writes = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/brand-kit") && (c.body as { action: string }).action === "write").map((c) => c.body as { spec: BrandKitSpec; expectRev?: number });
const setVal = (id: string, value: string) => fireEvent.change(screen.getByTestId(id), { target: { value } });
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
const setup = (makeType: "brand-kit" | "ad", presetId: string) => {
  const doc = createCanvasDoc(), frameId = createFrame(doc, { makeType, presetId, x: 0, y: 0 }, LOCAL);
  return { doc, frameId, frame: () => getFrame(doc, frameId)! };
};
function expectNamed(root: HTMLElement) {
  for (const el of root.querySelectorAll<HTMLInputElement>("button, input, select, textarea")) {
    expect(el.getAttribute("data-testid"), el.outerHTML.slice(0, 120)).toBeTruthy();
    expect(el.getAttribute("aria-label") || el.labels?.[0]?.textContent?.trim() || el.textContent?.trim(), el.outerHTML.slice(0, 120)).toBeTruthy();
  }
}

afterEach(() => { cleanup(); clearPicks(CANVAS); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("brand-kit panel", () => {
  let calls: Call[];
  beforeEach(() => { calls = mockFetch(); });

  it("handles empty state, neutral build, Escape collapse, picks build, palette & voice edits", async () => {
    const s1 = setup("brand-kit", "brand-page");
    render(<BrandPanel canvasId={CANVAS} doc={s1.doc} frame={s1.frame()} selectedNodeIds={[s1.frameId]} />);
    expect(screen.getByTestId("brand-empty")).toBeTruthy();
    expectNamed(screen.getByTestId("maker-panel-brand-kit"));
    fireEvent.keyDown(screen.getByTestId("brand-name"), { key: "Escape" });
    expect(screen.getByTestId("maker-panel-brand-kit-toggle").getAttribute("aria-expanded")).toBe("false");
    click("maker-panel-brand-kit-toggle");
    screen.getByTestId("brand-build").focus(); click("brand-build");
    await waitFor(() => expect(screen.getByTestId("brand-palette")).toBeTruthy());
    expect([document.activeElement === screen.getByTestId("brand-build"), screen.getByTestId("brand-build").textContent]).toEqual([true, "Rebuild from picks"]);
    expect(screen.getByTestId("brand-make-note").textContent).toMatch(/not on this build/);
    expect((screen.getByTestId("brand-save") as HTMLButtonElement).disabled).toBe(true);
    cleanup();

    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    addPick(CANVAS, { itemId: "fx-logo", part: null, role: "component" });
    const s2 = setup("brand-kit", "brand-page");
    render(<BrandPanel canvasId={CANVAS} doc={s2.doc} frame={s2.frame()} selectedNodeIds={[s2.frameId]} />);
    await waitFor(() => expect(screen.getByTestId("brand-pick-fx-photo").textContent).toBe("Dune photo"));
    setVal("brand-name", "Dune"); click("brand-build");
    await waitFor(() => expect(screen.getByTestId("brand-swatch-0")).toBeTruthy());
    expect(frameChildren(s2.doc, s2.frameId).find((n) => n.name === "brand.title")).toMatchObject({ text: "Dune" });

    click("brand-swatch-1"); setVal("brand-swatch-hex", "#ff0055");
    await waitFor(() => expect(frameChildren(s2.doc, s2.frameId).some((n) => n.type === "swatch" && n.hex === "#ff0055")).toBe(true));
    const nameBox = screen.getByTestId("brand-swatch-name") as HTMLInputElement, savedName = nameBox.value;
    setVal("brand-swatch-name", ""); fireEvent.blur(nameBox);
    expect(nameBox.value).toBe(savedName);

    const voice = screen.getByTestId("brand-voice") as HTMLInputElement;
    await waitFor(() => expect(voice.value).not.toBe(""));
    const derived = voice.value;
    setVal("brand-voice", `${derived}, bold`);
    await waitFor(() => expect((frameChildren(s2.doc, s2.frameId).find((n) => n.name === "brand.voice") as { text?: string })?.text).toBe([...derived.split(", "), "bold"].join(" · ")));
    setVal("brand-voice", `${derived}, bold, `);
    expect(voice.value).toBe(`${derived}, bold, `);
    expectNamed(screen.getByTestId("maker-panel-brand-kit"));
  });

  it("keeps the downloads in a menu that Escape, an outside press and a choice close without collapsing the panel", async () => {
    const s = setup("brand-kit", "brand-page");
    layoutKit(s.doc, s.frameId, deriveBrandKit({ name: "Ocean", sources: [], palette: ["#f2f6f8", "#0b2533", "#ff6a3d"] }).spec);
    render(<BrandPanel canvasId={CANVAS} doc={s.doc} frame={s.frame()} selectedNodeIds={[s.frameId]} />);
    const more = screen.getByTestId("brand-more"), isOpen = () => more.getAttribute("aria-expanded") === "true";
    const panelOpen = () => screen.getByTestId("maker-panel-brand-kit-toggle").getAttribute("aria-expanded");
    more.focus(); click("brand-more");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("brand-download-design")));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect([isOpen(), document.activeElement === more, panelOpen()]).toEqual([false, true, "true"]);
    click("brand-more"); fireEvent.pointerDown(screen.getByTestId("brand-name"));
    expect(isOpen()).toBe(false);
    URL.createObjectURL = vi.fn(() => "blob:x"); URL.revokeObjectURL = vi.fn();
    click("brand-more"); click("brand-download-tokens");
    expect([vi.mocked(URL.createObjectURL).mock.calls.length, isOpen()]).toEqual([1, false]);
  });

  it("saves with expectRev, preserves off-frame kit fields, gates Save-to-Made on unsaved edits, and rejects stale/unreadable/unlaid saves", async () => {
    const makeId = `m_${"a".repeat(32)}`, stored = storedKit();
    let wCount = 0;
    calls = mockFetch((c) => {
      if (c.method === "GET" && c.url === `/api/makes/${makeId}`) return Response.json({ make: makeRow(makeId, "f", 5, stored) });
      if (c.url !== `/api/makes/${makeId}/brand-kit`) return null;
      return ++wCount === 1 ? Response.json({ makeId, rev: 6, outputs: [{ kind: "design-md", url: "/x/DESIGN.md", bytes: 10 }] }) : Response.json({ error: "stale", rev: 7 }, { status: 409 });
    });
    const { doc, frameId, frame } = setup("brand-kit", "brand-page");
    layoutKit(doc, frameId, stored); setFrameMake(doc, frameId, makeId, LOCAL);
    render(<QueryClientProvider client={new QueryClient()}><BrandPanel canvasId={CANVAS} doc={doc} frame={frame()} selectedNodeIds={[frameId]} /><MakeActions canvasId={CANVAS} doc={doc} frame={frame()} /></QueryClientProvider>);
    const madeBtn = () => screen.getByTestId("make-save") as HTMLButtonElement;
    expect(madeBtn().disabled).toBe(false);
    setVal("brand-radius", "20");
    expect([madeBtn().disabled, screen.getByTestId("make-save-waits").textContent]).toEqual([true, "Use Save to make before saving this kit to Made."]);

    click("brand-save");
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.expectRev).toBe(5);
    expect(writes(calls)[0]!.spec).toMatchObject({ radius: 20, assets: expect.arrayContaining([expect.objectContaining({ itemId: "fx-a9" })]) });
    expect(writes(calls)[0]!.spec.typefaces.find((t) => t.role === "mono")?.family).toBe("JetBrains Mono");
    expect(madeBtn().disabled).toBe(false);

    click("brand-save");
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/changed somewhere else/));
    cleanup();

    for (const [resp, msg] of [
      [Response.json({ error: "down" }, { status: 503 }), /reopen/i],
      [Response.json({ make: makeRow(makeId, "f", 6, { name: "Old", colors: ["#fff"] }) }), /cannot read/],
      [Response.json({ make: makeRow(makeId, "f", 0, null) }), /Rebuild from picks/],
    ] as const) {
      let reads = 0;
      const c2 = mockFetch((c) => (c.method === "GET" && c.url === `/api/makes/${makeId}` ? (reads++, resp.clone()) : null));
      const s = setup("brand-kit", "brand-page");
      layoutKit(s.doc, s.frameId, stored); setFrameMake(s.doc, s.frameId, makeId, LOCAL);
      render(<BrandPanel canvasId={CANVAS} doc={s.doc} frame={s.frame()} selectedNodeIds={[s.frameId]} />);
      await waitFor(() => expect(reads).toBe(1));
      click("brand-save");
      await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(msg));
      expect(writes(c2)).toHaveLength(0);
      cleanup();
    }

    const dup = setup("brand-kit", "brand-page");
    layoutKit(dup.doc, dup.frameId, deriveBrandKit({ name: "Copied", sources: [], palette: ["#ffeedd", "#221100", "#ff3355"] }).spec);
    const neutral = deriveBrandKit({ name: "Copied", sources: [] }).spec;
    let derives = 0;
    const c3 = mockFetch((c) => {
      if (c.method === "POST" && c.url === "/api/makes") return Response.json({ make: makeRow(makeId, dup.frameId, 0, null) });
      if (c.url !== `/api/makes/${makeId}/brand-kit`) return null;
      const b = c.body as { action: string; expectRev?: number };
      return b.action === "derive"
        ? Response.json({ makeId, rev: ++derives, spec: neutral, madeFrom: [], plan: brandKitPlan(neutral, dup.frame()).plan, notes: [] })
        : Response.json({ makeId, rev: (b.expectRev ?? 0) + 1, outputs: [] });
    });
    render(<BrandPanel canvasId={CANVAS} doc={dup.doc} frame={dup.frame()} selectedNodeIds={[dup.frameId]} />);
    expect((screen.getByTestId("brand-save") as HTMLButtonElement).disabled).toBe(true);
    setLocked(dup.doc, [dup.frameId], true, LOCAL); click("brand-build");
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/locked/));
    click("brand-save");
    await waitFor(() => expect(screen.getByTestId("brand-error").textContent).toMatch(/could not be laid out/));
    expect(writes(c3)).toHaveLength(0);
    setLocked(dup.doc, [dup.frameId], false, LOCAL); click("brand-build");
    await waitFor(() => expect(derives).toBe(2));
    click("brand-save");
    await waitFor(() => expect(writes(c3)).toHaveLength(1));
    expect(writes(c3)[0]!.expectRev).toBe(2);
  });
});

describe("ad panel", () => {
  let calls: Call[];
  beforeEach(() => { calls = mockFetch(); });

  it("enforces empty state, composes from picks, switches templates, uses canvas kit colors, and guards lock/cap/races", async () => {
    const s1 = setup("ad", "ad-square");
    render(<AdPanel canvasId={CANVAS} doc={s1.doc} frame={s1.frame()} selectedNodeIds={[s1.frameId]} />);
    expect(screen.getByTestId("ad-empty")).toBeTruthy();
    expect([(screen.getByTestId("ad-compose") as HTMLButtonElement).disabled, (screen.getByTestId("ad-template-overlay") as HTMLButtonElement).disabled]).toEqual([true, true]);
    expectNamed(screen.getByTestId("maker-panel-ad"));
    cleanup();

    addPick(CANVAS, { itemId: "fx-photo", part: null, role: "background" });
    addPick(CANVAS, { itemId: "fx-logo", part: null, role: "component" });
    const s2 = setup("ad", "ad-portrait");
    render(<AdPanel canvasId={CANVAS} doc={s2.doc} frame={s2.frame()} selectedNodeIds={[s2.frameId]} />);
    setVal("ad-headline", "Quiet light"); setVal("ad-cta", "Shop now"); click("ad-compose");
    await waitFor(() => expect(frameChildren(s2.doc, s2.frameId).some((n) => n.name === "ad.headline")).toBe(true));
    expect(frameChildren(s2.doc, s2.frameId).map((n) => n.name)).toEqual(expect.arrayContaining(["ad.background", "ad.scrim", "ad.cta", "ad.component.0"]));
    click("ad-template-inset");
    await waitFor(() => expect(frameChildren(s2.doc, s2.frameId).map((n) => n.name)).not.toContain("ad.scrim"));
    setVal("ad-headline", "Louder");
    expect(screen.getByTestId("ad-dirty")).toBeTruthy();
    cleanup();

    const locked = setup("ad", "ad-square");
    setLocked(locked.doc, [locked.frameId], true, LOCAL);
    render(<AdPanel canvasId={CANVAS} doc={locked.doc} frame={locked.frame()} selectedNodeIds={[locked.frameId]} />);
    setVal("ad-headline", "Quiet");
    const before = calls.length;
    await act(async () => click("ad-compose"));
    await waitFor(() => expect(screen.getByTestId("ad-error").textContent).toContain("The frame is locked"));
    expect(calls.slice(before).filter((c) => c.method === "POST")).toHaveLength(0);
    cleanup();

    const full = setup("ad", "ad-square"), mCalls = mockMakes();
    for (let i = 0; i < 398; i++) addText(full.doc, { frameId: full.frameId, text: `t${i}`, x: 0, y: 0, width: 10, height: 10 }, LOCAL);
    render(<AdPanel canvasId={CANVAS} doc={full.doc} frame={full.frame()} selectedNodeIds={[full.frameId]} />);
    setVal("ad-headline", "Quiet"); setVal("ad-cta", "Shop");
    await act(async () => click("ad-compose"));
    await waitFor(() => expect(screen.getByTestId("ad-error").textContent).toMatch(/the most is 400/));
    expect(mCalls.filter((c) => c.method === "POST")).toHaveLength(0);
    cleanup();

    const race = setup("ad", "ad-square"), rCalls = mockMakes({ failFor: () => (setLocked(race.doc, [race.frameId], true, LOCAL), null) });
    render(<AdPanel canvasId={CANVAS} doc={race.doc} frame={race.frame()} selectedNodeIds={[race.frameId]} />);
    setVal("ad-headline", "Quiet");
    await act(async () => click("ad-compose"));
    await waitFor(() => expect(screen.getByTestId("ad-error").textContent).toMatch(/locked/i));
    expect(rCalls.filter((c) => c.url === "/api/makes/ad-specs")).toHaveLength(0);
    cleanup();

    clearPicks(CANVAS);
    const kitTest = setup("ad", "ad-square");
    mockFetch();
    const kitFrame = createFrame(kitTest.doc, { makeType: "brand-kit", presetId: "brand-page", x: 3000, y: 0 }, LOCAL);
    layoutKit(kitTest.doc, kitFrame, deriveBrandKit({ name: "Ocean", sources: [], palette: ["#f2f6f8", "#0b2533", "#ff6a3d"] }).spec);
    render(<AdPanel canvasId={CANVAS} doc={kitTest.doc} frame={kitTest.frame()} selectedNodeIds={[kitTest.frameId]} />);
    expect((screen.getByTestId("ad-colors") as HTMLSelectElement).value).toBe(`kit:${kitFrame}`);
    setVal("ad-headline", "Ocean days");
    await act(async () => click("ad-compose"));
    await waitFor(() => expect(frameChildren(kitTest.doc, kitTest.frameId).some((n) => n.name === "ad.headline")).toBe(true));
    expect(getFrame(kitTest.doc, kitTest.frameId)!.background?.toLowerCase()).toBe("#f2f6f8");
  });
});
