import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CANVAS_SPEC, VIEW_KEY_PATTERN, type ItemKind, type StashItem } from "@stash/schema";
import { FIXTURES, ITEM_KINDS, KIND_RENDERERS, expectAccessibleControls, expectNoFallback, expectNoRawSvg, nodeFor, realItems, stubBrowser } from "./helpers";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const WIDTHS = [{ w: 100, detail: "tiny" }, { w: 240, detail: "compact" }, { w: 600, detail: "full" }] as const;

function renderSheet(item: StashItem, screenWidth: number, view: Record<string, unknown> = {}) {
  const onViewChange = vi.fn();
  const { Sheet } = KIND_RENDERERS[item.kind as ItemKind] as unknown as { Sheet: (p: { item: StashItem; node: ReturnType<typeof nodeFor>; screenWidth: number; onViewChange: typeof onViewChange }) => React.ReactNode };
  return { ...render(<Sheet item={item} node={nodeFor(item, view)} screenWidth={screenWidth} onViewChange={onViewChange} />), onViewChange };
}
const sheetRoot = (c: HTMLElement) => { const r = c.querySelectorAll<HTMLElement>("[data-testid='item-sheet']"); expect(r).toHaveLength(1); return r[0]!; };

function expectAllowedWrites(kind: ItemKind, spy: ReturnType<typeof vi.fn>) {
  const allowed = new Set(CANVAS_SPEC[kind].viewKeys);
  for (const [arg] of spy.mock.calls) for (const key of Object.keys(arg as object)) {
    expect(VIEW_KEY_PATTERN.test(key), `${kind}: ${key} is not a view key`).toBe(true);
    expect(allowed.has(key), `${kind}: ${key} not in CANVAS_SPEC viewKeys`).toBe(true);
  }
}
function poke(container: HTMLElement) {
  for (const b of container.querySelectorAll<HTMLButtonElement>("button:not([disabled])")) fireEvent.click(b);
  for (const i of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
    fireEvent.change(i, { target: { value: i.type === "number" || i.type === "range" ? String(Number(i.getAttribute("min") ?? 0) + 1) : "Changed" } });
  }
}

describe("sheets", () => {
  it("no registry entry is still the fallback", () => expectNoFallback("Sheet"));

  it.each(ITEM_KINDS)("fixture %s renders all LOD widths, writes allowed view keys, and simplifies at tiny width", (kind) => {
    stubBrowser();
    let fullControls = 0;
    for (const { w, detail } of [...WIDTHS].reverse()) {
      const { container, onViewChange, unmount } = renderSheet(FIXTURES[kind], w), root = sheetRoot(container);
      expect([root.dataset.kind, root.dataset.detail]).toEqual([kind, detail]);
      expectAccessibleControls(container, `${kind} sheet @${w}`); expectNoRawSvg(container, `${kind} sheet @${w}`);
      if (detail === "full") fullControls = container.querySelectorAll("button, input, textarea").length;
      if (detail === "tiny") { expect(container.querySelectorAll("button, input, textarea").length).toBeLessThanOrEqual(fullControls); expect(container.querySelectorAll("input, textarea")).toHaveLength(0); }
      poke(container); expectAllowedWrites(kind, onViewChange);
      if (!CANVAS_SPEC[kind].viewKeys.length) expect(onViewChange).not.toHaveBeenCalled();
      unmount();
    }
  });

  describe("view keys per kind", () => {
    it("image, video, font-family, link, recipe, brand-guideline, prompt write expected view keys", () => {
      const { writeText } = stubBrowser();
      const img = renderSheet(FIXTURES.image, 600);
      fireEvent.click(screen.getByTestId("image-crop-1:1")); expect(img.onViewChange).toHaveBeenCalledWith({ viewCrop: "1:1" });
      cleanup();

      const vid = renderSheet(FIXTURES.video, 600, { viewLoop: false, viewMuted: true, viewTrimIn: 2 });
      expect(screen.getByTestId("video-sheet-player-loop").getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(screen.getByTestId("video-sheet-player-loop")); expect(vid.onViewChange).toHaveBeenCalledWith({ viewLoop: true });
      fireEvent.click(screen.getByTestId("video-sheet-player-mute")); expect(vid.onViewChange).toHaveBeenCalledWith({ viewMuted: false });
      expect((screen.getByTestId("video-trim-in") as HTMLInputElement).value).toBe("2");
      fireEvent.change(screen.getByTestId("video-trim-out"), { target: { value: "9" } }); expect(vid.onViewChange).toHaveBeenCalledWith({ viewTrimOut: 9 });
      fireEvent.click(screen.getByTestId("video-poster-time")); expect(vid.onViewChange).toHaveBeenCalledWith({ viewPosterTime: 0 });
      cleanup();
      expect(renderSheet(FIXTURES.video, 100).container.querySelector("video")).toBeNull(); expect(screen.getByTestId("video-sheet-poster")).toBeTruthy();
      cleanup();

      const font = renderSheet(FIXTURES["font-family"], 600, { viewSampleText: "Hello", viewFontSize: 30 });
      expect([screen.getByTestId("font-sheet-specimen").textContent, screen.getByTestId("font-sheet-specimen").style.fontSize]).toEqual(["Hello", "30px"]);
      fireEvent.change(screen.getByTestId("font-sheet-size"), { target: { value: "72" } }); expect(font.onViewChange).toHaveBeenCalledWith({ viewFontSize: 72 });
      fireEvent.change(screen.getByTestId("font-sheet-axis-wght"), { target: { value: "650" } }); expect(font.onViewChange).toHaveBeenCalledWith({ viewAxes: { wght: 650 } });
      fireEvent.click(screen.getByTestId("font-sheet-weight-900")); expect(font.onViewChange).toHaveBeenCalledWith({ viewFontWeight: 900 });
      fireEvent.click(screen.getByTestId("font-sheet-style-italic")); expect(font.onViewChange).toHaveBeenCalledWith({ viewFontStyle: "italic" });
      fireEvent.change(screen.getByTestId("font-sheet-sample-text"), { target: { value: "Abc" } }); expect(font.onViewChange).toHaveBeenCalledWith({ viewSampleText: "Abc" });
      cleanup();

      const lnk = renderSheet(FIXTURES.link, 600, { viewTitle: "Mine" });
      expect(screen.getByTestId("item-sheet").textContent).toContain("Mine");
      fireEvent.change(screen.getByTestId("link-view-note"), { target: { value: "remember" } }); expect(lnk.onViewChange).toHaveBeenCalledWith({ viewNote: "remember" });
      cleanup();

      const rec = renderSheet(FIXTURES.recipe, 600);
      expect(screen.getByTestId("recipe-sheet-step").textContent).toContain("Remove silences");
      fireEvent.click(screen.getByTestId("recipe-step-next")); expect(rec.onViewChange).toHaveBeenCalledWith({ viewStep: 2 });
      cleanup();
      renderSheet(FIXTURES.recipe, 600, { viewStep: 2 }); expect(screen.getByTestId("recipe-sheet-step").textContent).toContain("Add captions");
      cleanup();

      const bg = renderSheet({ ...FIXTURES["brand-guideline"], payload: { ...FIXTURES["brand-guideline"].payload, pages: [FIXTURES["brand-guideline"].payload.pages[0]!, { ...FIXTURES["brand-guideline"].payload.pages[0]!, label: "Type", page: 2 }] } }, 600);
      fireEvent.click(screen.getByTestId("guideline-sheet-next")); expect(bg.onViewChange).toHaveBeenCalledWith({ viewPage: 1 });
      cleanup();

      const pr = renderSheet(FIXTURES.prompt, 600), text = pr.container.querySelector("pre")!;
      // The canvas leaves touch drags to elements marked as scrollers.
      expect([text.classList.contains("overflow-auto"), text.hasAttribute("data-panel-scroll")]).toEqual([true, true]);
      fireEvent.click(screen.getByTestId("prompt-sheet-copy")); expect(writeText).toHaveBeenCalledWith(FIXTURES.prompt.payload.text); expect(pr.onViewChange).not.toHaveBeenCalled();
      cleanup();
      renderSheet({ ...FIXTURES.prompt, payload: { ...FIXTURES.prompt.payload, text: "1", placeholder: true } }, 600);
      expect(screen.getByTestId("prompt-placeholder")).toBeTruthy(); expect(screen.queryByTestId("prompt-sheet-copy")).toBeNull();
    });

    it("site template switches pages atomically and handles scroll echo vs external updates", () => {
      const item = { ...FIXTURES["site-template"], payload: { ...FIXTURES["site-template"].payload, pages: [FIXTURES["site-template"].payload.pages[0]!, { ...FIXTURES["site-template"].payload.pages[0]!, name: "About" }] } };
      const { onViewChange } = renderSheet(item, 600);
      fireEvent.click(screen.getByTestId("site-sheet-page-1")); expect(onViewChange).toHaveBeenCalledWith({ viewPage: 1, viewScroll: 0 });
      cleanup();

      const onScrollView = vi.fn(), { Sheet } = KIND_RENDERERS["site-template"];
      const { rerender } = render(<Sheet item={FIXTURES["site-template"]} node={nodeFor(FIXTURES["site-template"], {})} screenWidth={600} onViewChange={onScrollView} />);
      const box = screen.getByTestId("site-sheet-scroll");
      Object.defineProperties(box, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 200 } });
      box.scrollTop = 333; fireEvent.scroll(box); expect(onScrollView).toHaveBeenCalledWith({ viewScroll: 0.42 });
      rerender(<Sheet item={FIXTURES["site-template"]} node={nodeFor(FIXTURES["site-template"], { viewScroll: 0.42 })} screenWidth={600} onViewChange={onScrollView} />);
      expect(box.scrollTop).toBe(333);
      rerender(<Sheet item={FIXTURES["site-template"]} node={nodeFor(FIXTURES["site-template"], { viewScroll: 0.5 })} screenWidth={600} onViewChange={onScrollView} />);
      expect(box.scrollTop).toBe(400);
    });
  });

  describe("real library data", () => {
    let items: StashItem[] = [];
    beforeAll(() => { items = realItems(2); });
    it("renders each sampled item at every width and writes only allowed keys", () => {
      stubBrowser(); expect(items.length).toBeGreaterThan(10);
      for (const item of items) for (const { w, detail } of WIDTHS) {
        const { container, onViewChange, unmount } = renderSheet(item, w), root = sheetRoot(container);
        expect([root.dataset.kind, root.dataset.detail]).toEqual([item.kind, detail]);
        expectAccessibleControls(container, `${item.id} sheet @${w}`); expectNoRawSvg(container, `${item.id} sheet @${w}`);
        poke(container); expectAllowedWrites(item.kind, onViewChange);
        unmount();
      }
    });
  });
});
