/** Every frame puts its maker first. Optional fields and arrangement share one session disclosure. */
import { createCanvasDoc, createFrame, getFrame, LOCAL, ops } from "@stash/doc";
import { FIXTURES } from "@stash/schema/fixtures";
import { type MakeType } from "@stash/schema";
import { summaryFromItem } from "@/canvas/summary";
import { dropOnTarget } from "@/maker/site/item-drop";
import { clearPicks, getPicks } from "@/maker/picks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";

vi.mock("@/agent-ui/CanvasAgentLayer", () => ({ CanvasAgentLayer: () => null }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }))));
afterEach(() => {
  cleanup();
  clearPicks("test");
  sessionStorage.removeItem("stash:inspector:advanced");
  vi.unstubAllGlobals();
});

const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

function open(makeType: MakeType, view: { width: number; height: number }) {
  const doc = createCanvasDoc();
  const preset = { storyboard: "sb-wide", "app-screen": "app-iphone", motion: "motion-wide", ad: "ad-square", board: "board-free", site: "site-desktop", clip: "clip-wide", "brand-kit": "brand-page" }[makeType];
  const frame = createFrame(doc, { makeType, presetId: preset, x: 0, y: 0, name: "F" }, LOCAL);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <CanvasHost canvasId="test" doc={doc} viewportSize={view} initialViewport={{ x: view.width / 2, y: view.height / 2, zoom: 0.2 }} />
    </QueryClientProvider>,
  );
  fireEvent.pointerDown(screen.getByTestId(`maker-frame-${frame}`), { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
  fireEvent.pointerUp(screen.getByTestId("canvas-host"), { pointerId: 1 });
  if (view.width < 640) fireEvent.click(screen.getByTestId("maker-inspector-open"));
  return { doc, frame };
}

describe("3z WARN 6: make-first inspector", () => {
  for (const view of [{ width: 390, height: 844 }, { width: 1440, height: 900 }])
    for (const [makeType, panel] of [["storyboard", "maker-panel-storyboard"], ["app-screen", "maker-panel-app-screen"], ["motion", "motion-transport"],
      ["ad", "ad-template"], ["brand-kit", "brand-build"], ["board", "maker-board-palette"], ["clip", "clip-create"], ["site", "site-start"]] as const)
      it(`${makeType} at ${view.width}: the make panel first, frame settings collapsed, Save to Made after the editing controls`, async () => {
        open(makeType, view);
        const edit = await waitFor(() => screen.getByTestId(panel));
        const settings = screen.getByTestId("maker-frame-settings");
        expect(before(edit, settings)).toBe(true);
        const inspector = screen.getByTestId("maker-inspector");
        expect(within(inspector).getByRole("button", { name: "Rename frame F" })).toBeTruthy();
        expect(screen.queryByTestId("maker-frame-w")).toBeNull();
        expect(screen.queryByTestId("maker-frame-lock")).toBeNull();
        const toggle = screen.getByTestId("maker-frame-settings-toggle");
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(before(edit, screen.getByTestId("make-save"))).toBe(true);
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByTestId("maker-inspector-frame")).toBeTruthy();
      });

  it("shows the name and actual dimensions once, and edits the frame without a second header", () => {
    const { doc, frame } = open("ad", { width: 1440, height: 900 });
    const inspector = screen.getByTestId("maker-inspector");
    const ui = within(inspector);
    expect(ui.getAllByText("F")).toHaveLength(1);
    expect(inspector.textContent?.match(/1080 × 1080/g)).toHaveLength(1);
    expect(ui.queryByText("Ad")).toBeNull();
    expect(ui.getByText("Ad · 1080 × 1080 px")).toBeTruthy();
    expect(ui.getAllByRole("textbox")).toEqual([ui.getByTestId("ad-headline")]);
    fireEvent.click(ui.getByRole("button", { name: "Rename frame F" }));
    const name = ui.getByLabelText("Frame name");
    fireEvent.change(name, { target: { value: "After hours" } });
    fireEvent.keyDown(name, { key: "Enter" });
    expect(getFrame(doc, frame)?.name).toBe("After hours");
    for (const label of ["Size", "W", "H", "Fill"]) expect(ui.queryByLabelText(label)).toBeNull();
    fireEvent.click(ui.getByRole("button", { name: "Advanced" }));
    expect(ui.getByRole("textbox", { name: "Subline" })).toBeTruthy();
    expect(ui.getByRole("textbox", { name: "Call to action" })).toBeTruthy();
    fireEvent.change(ui.getByLabelText("Size"), { target: { value: "ad-portrait" } });
    expect(getFrame(doc, frame)?.height).toBe(1350);
    for (const [label, value] of [["W", "800"], ["H", "900"], ["Fill", "#abcdef"]] as const) {
      const input = ui.getByLabelText(label);
      fireEvent.change(input, { target: { value } });
      fireEvent.blur(input);
    }
    expect(getFrame(doc, frame)).toMatchObject({ width: 800, height: 900, background: "#abcdef" });
    expect(ui.getByText("Ad · 800 × 900 px")).toBeTruthy();
  });

  it("remembers Advanced after the sheet closes and reopens", () => {
    open("board", { width: 390, height: 844 });
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Rename frame F");
    fireEvent.click(screen.getByTestId("maker-inspector-close"));
    expect(document.activeElement).toBe(screen.getByTestId("maker-inspector-open"));
    fireEvent.click(screen.getByTestId("maker-inspector-open"));
    expect(screen.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.queryByTestId("maker-frame-h")).toBeNull();
  });

  it("accepts a real item summary as an ad background or logo and enables layout choices", () => {
    open("ad", { width: 1440, height: 900 });
    const item = { ...summaryFromItem(FIXTURES.image), cover: FIXTURES.image.payload };
    const drop = (name: string) => act(() => { dropOnTarget(screen.getByRole("group", { name }), [item]); });
    drop("Background");
    expect(getPicks("test")[0]).toMatchObject({ itemId: item.id, role: "background" });
    expect((screen.getByTestId("ad-template-overlay") as HTMLButtonElement).disabled).toBe(false);
    drop("Components");
    expect(getPicks("test")[0]?.role).toBe("component");
    expect(screen.getByTestId(`ad-component-${item.id}`).getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps a logo drop separate from the surrounding brand sources", () => {
    open("brand-kit", { width: 1440, height: 900 });
    const item = { ...summaryFromItem(FIXTURES.image), cover: FIXTURES.image.payload };
    const drop = (name: string) => act(() => { dropOnTarget(screen.getByRole("group", { name }), [item]); });
    drop("Brand sources");
    expect(getPicks("test")[0]?.role).toBe("background");
    drop("Brand logos");
    expect(getPicks("test")[0]?.role).toBe("component");
  });

  it("rejects remote and non-image ad and brand media before changing picks or draft", () => {
    const image = { ...summaryFromItem(FIXTURES.image), cover: FIXTURES.image.payload };
    const remote = { ...image, id: "remote", cover: { ...image.cover, media: { root: "remote" as const, url: "https://example.invalid/cover" } } };
    const video = { ...image, id: "video", kind: "video" as const };
    for (const kind of ["ad", "brand-kit"] as const) {
      open(kind, { width: 1440, height: 900 });
      if (kind === "ad") fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
      for (const name of kind === "ad" ? ["Background", "Contact sheet background", "Components"] : ["Brand logos"]) {
        const target = screen.getByRole("group", { name });
        for (const invalid of [remote, video]) {
          const batch = name === "Components" || name === "Brand logos" ? [image, invalid] : [invalid];
          act(() => { dropOnTarget(target, batch); });
          expect.soft(getPicks("test"), name).toEqual([]);
          expect.soft(within(target).queryByRole("alert")?.textContent ?? "", name).toMatch(/image/i);
        }
      }
      if (kind === "ad") expect.soft((screen.getByTestId("ad-template-overlay") as HTMLButtonElement).disabled).toBe(true);
      cleanup();
      clearPicks("test");
    }
  });

  it("keeps the newer background drop when a Layers lookup resolves late", async () => {
    const { doc } = open("ad", { width: 1440, height: 900 });
    const item = { ...FIXTURES.image, cover: FIXTURES.image.payload };
    let id = "";
    act(() => { id = ops.placeItem(doc, { itemId: item.id, itemKind: "image", x: 700, y: 0, cache: { title: item.title } }, LOCAL); });
    fireEvent.click(screen.getByRole("button", { name: "Show layers" }));
    const row = screen.getByTestId(`canvas-layer-row-${id}`);
    row.hasPointerCapture = () => true;
    const background = screen.getByRole("group", { name: "Background" });
    const newer = { ...summaryFromItem(item), id: "newer" };
    const hit = document.elementFromPoint;
    try {
      document.elementFromPoint = () => background;
      let resolve!: (response: Response) => void;
      const pending = new Promise<Response>((done) => { resolve = done; });
      const fetch = vi.fn().mockReturnValueOnce(pending).mockImplementation(async () => Response.json({ item }));
      vi.stubGlobal("fetch", fetch);
      fireEvent.pointerUp(row, { pointerId: 2 });
      expect(fetch).toHaveBeenCalledTimes(1);
      act(() => { dropOnTarget(background, [newer]); });
      await act(async () => { resolve(Response.json({ item })); });
      expect(getPicks("test").map((p) => p.itemId)).toEqual([newer.id]);
      expect(screen.getByTestId(`ad-bg-${newer.id}`).getAttribute("aria-pressed")).toBe("true");
    } finally {
      document.elementFromPoint = hit;
    }
  });

  it("hides portalled ad fields and compose with the ad tools and restores the draft", () => {
    open("ad", { width: 1440, height: 900 });
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const subline = () => screen.queryByRole("textbox", { name: "Subline" });
    const compose = () => screen.queryByRole("button", { name: "Compose ad" });
    fireEvent.change(subline()!, { target: { value: "Keep this draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Hide Ad tools" }));
    expect([!!subline(), !!compose()]).toEqual([false, false]);
    expect(screen.getByRole("button", { name: "Advanced" }).getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Show Ad tools" }));
    expect((subline() as HTMLTextAreaElement).value).toBe("Keep this draft");
    expect(compose()).toBeTruthy();
  });

  it("wraps Tab and Shift+Tab inside the phone Inspector", () => {
    open("board", { width: 390, height: 844 });
    const inspector = screen.getByTestId("maker-inspector");
    const first = inspector.querySelector<HTMLElement>("header button")!;
    first.focus();
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
    const last = document.activeElement!;
    expect(inspector.contains(last) && last !== first).toBe(true);
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it("reverts the phone Inspector field on first Escape and closes on second Escape", () => {
    open("board", { width: 390, height: 844 });
    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));
    const field = screen.getByTestId<HTMLInputElement>("maker-frame-w");
    field.focus();
    const original = field.value;
    fireEvent.change(field, { target: { value: "123" } });
    expect(field.value).toBe("123");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByTestId("maker-inspector")).toBeTruthy();
    expect(field.value).toBe(original);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("maker-inspector-open"));
  });

  it("closes the phone Inspector on Escape and restores focus to Inspect", () => {
    open("board", { width: 390, height: 844 });
    const close = screen.getByTestId("maker-inspector-close");
    close.focus();
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByTestId("maker-inspector")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("maker-inspector-open"));
  });

  it("ignores a plain left-button drag across an Inspector drop zone", () => {
    open("ad", { width: 1440, height: 900 });
    const target = screen.getByRole("group", { name: "Background" });
    const hit = document.elementFromPoint;
    try {
      document.elementFromPoint = () => target;
      fireEvent.pointerDown(document.body, { button: 0, pointerId: 2, clientX: 50, clientY: 50 });
      fireEvent.pointerMove(window, { pointerId: 2, clientX: 1200, clientY: 200, buttons: 1 });
      expect(target.hasAttribute("data-drop-active")).toBe(false);
    } finally {
      document.elementFromPoint = hit;
    }
  });

  it.each([["vertical", 100, 290], ["horizontal", 1200, 202]] as const)("delivers a %s Layers drag to the Inspector and respects Escape", async (_, x, y) => {
    const { doc } = open("ad", { width: 1440, height: 900 });
    const item = { ...FIXTURES.image, cover: FIXTURES.image.payload };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ item })));
    let id = "";
    act(() => {
      id = ops.placeItem(doc, { itemId: item.id, itemKind: "image", x: 700, y: 0, cache: { title: item.title } }, LOCAL);
    });
    const before = ops.listItemNodes(doc);
    fireEvent.click(screen.getByRole("button", { name: "Show layers" }));
    const row = screen.getByTestId(`canvas-layer-row-${id}`);
    let captured = false;
    row.setPointerCapture = () => { captured = true; };
    row.releasePointerCapture = () => { captured = false; };
    row.hasPointerCapture = () => captured;
    const drag = (pointerId: number) => {
      fireEvent.pointerDown(row, { pointerId, button: 0, clientX: 100, clientY: 200 });
      fireEvent.pointerMove(row, { pointerId, buttons: 1, clientX: x, clientY: y });
      expect(captured).toBe(true);
    };
    const target = screen.getByRole("group", { name: "Background" });
    const hit = document.elementFromPoint;
    try {
      document.elementFromPoint = () => target;
      drag(2);
      expect(target.hasAttribute("data-drop-active")).toBe(true);
      fireEvent.keyDown(row, { key: "Escape" });
      fireEvent.pointerUp(row, { pointerId: 2 });
      expect(target.hasAttribute("data-drop-active")).toBe(false);
      expect(getPicks("test")).toHaveLength(0);
      drag(3);
      fireEvent.pointerUp(row, { pointerId: 3, clientX: x, clientY: y });
      await waitFor(() => expect(getPicks("test")[0]?.itemId).toBe(item.id));
      expect(ops.listItemNodes(doc)).toEqual(before);
    } finally {
      document.elementFromPoint = hit;
    }
  });
});
