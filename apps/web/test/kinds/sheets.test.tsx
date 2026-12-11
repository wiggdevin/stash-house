import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CANVAS_SPEC, VIEW_KEY_PATTERN, type ItemKind, type StashItem } from "@stash/schema";
import {
  FIXTURES,
  ITEM_KINDS,
  KIND_RENDERERS,
  expectAccessibleControls,
  expectNoFallback,
  expectNoRawSvg,
  nodeFor,
  realItems,
  stubBrowser,
} from "./helpers";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WIDTHS = [{ w: 100, detail: "tiny" }, { w: 240, detail: "compact" }, { w: 600, detail: "full" }] as const;

function renderSheet(item: StashItem, screenWidth: number, view: Record<string, unknown> = {}) {
  const onViewChange = vi.fn();
  const { Sheet } = KIND_RENDERERS[item.kind as ItemKind] as unknown as {
    Sheet: (p: { item: StashItem; node: ReturnType<typeof nodeFor>; screenWidth: number; onViewChange: typeof onViewChange }) => React.ReactNode;
  };
  const utils = render(<Sheet item={item} node={nodeFor(item, view)} screenWidth={screenWidth} onViewChange={onViewChange} />);
  return { ...utils, onViewChange };
}

function sheetRoot(container: HTMLElement) {
  const roots = container.querySelectorAll<HTMLElement>("[data-testid='item-sheet']");
  expect(roots).toHaveLength(1);
  return roots[0]!;
}

/** Every key written must be a view key allowed for the kind. */
function expectAllowedWrites(kind: ItemKind, spy: ReturnType<typeof vi.fn>) {
  const allowed = new Set(CANVAS_SPEC[kind].viewKeys);
  for (const [arg] of spy.mock.calls) {
    for (const key of Object.keys(arg as object)) {
      expect(VIEW_KEY_PATTERN.test(key), `${kind}: ${key} is not a view key`).toBe(true);
      expect(allowed.has(key), `${kind}: ${key} not in CANVAS_SPEC viewKeys`).toBe(true);
    }
  }
}

/** Click every button and change every input. */
function poke(container: HTMLElement) {
  for (const b of container.querySelectorAll<HTMLButtonElement>("button:not([disabled])")) fireEvent.click(b);
  for (const i of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>("input, textarea")) {
    const value = i.type === "number" || i.type === "range" ? String(Number(i.getAttribute("min") ?? 0) + 1) : "Changed";
    fireEvent.change(i, { target: { value } });
  }
}

describe("sheets", () => {
  it("no registry entry is still the fallback", () => {
    expectNoFallback("Sheet");
  });

  describe.each(ITEM_KINDS)("fixture %s", (kind) => {
    it.each(WIDTHS)("renders at screenWidth $w as $detail", ({ w, detail }) => {
      stubBrowser();
      const { container } = renderSheet(FIXTURES[kind], w);
      const root = sheetRoot(container);
      expect(root.dataset.kind).toBe(kind);
      expect(root.dataset.detail).toBe(detail);
      expectAccessibleControls(container, `${kind} sheet @${w}`);
      expectNoRawSvg(container, `${kind} sheet @${w}`);
    });

    it("writes only CANVAS_SPEC view keys through onViewChange", () => {
      stubBrowser();
      for (const { w } of WIDTHS) {
        const { container, onViewChange, unmount } = renderSheet(FIXTURES[kind], w);
        poke(container);
        expectAllowedWrites(kind, onViewChange);
        if (CANVAS_SPEC[kind].viewKeys.length === 0) expect(onViewChange).not.toHaveBeenCalled();
        unmount();
      }
    });

    it("steps detail down when the node is small", () => {
      const full = renderSheet(FIXTURES[kind], 600);
      const fullControls = full.container.querySelectorAll("button, input, textarea").length;
      full.unmount();
      const tiny = renderSheet(FIXTURES[kind], 100);
      expect(tiny.container.querySelectorAll("button, input, textarea").length).toBeLessThanOrEqual(fullControls);
      expect(tiny.container.querySelectorAll("input, textarea")).toHaveLength(0);
    });
  });

  describe("view keys per kind", () => {
    it("image writes viewCrop", () => {
      const { onViewChange } = renderSheet(FIXTURES.image, 600);
      fireEvent.click(screen.getByTestId("image-crop-1:1"));
      expect(onViewChange).toHaveBeenCalledWith({ viewCrop: "1:1" });
    });

    it("video writes loop, mute, trim and poster time, and reads them back", () => {
      const { onViewChange } = renderSheet(FIXTURES.video, 600, { viewLoop: false, viewMuted: true, viewTrimIn: 2 });
      expect(screen.getByTestId("video-sheet-player-loop").getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(screen.getByTestId("video-sheet-player-loop"));
      expect(onViewChange).toHaveBeenCalledWith({ viewLoop: true });
      fireEvent.click(screen.getByTestId("video-sheet-player-mute"));
      expect(onViewChange).toHaveBeenCalledWith({ viewMuted: false });
      expect((screen.getByTestId("video-trim-in") as HTMLInputElement).value).toBe("2");
      fireEvent.change(screen.getByTestId("video-trim-out"), { target: { value: "9" } });
      expect(onViewChange).toHaveBeenCalledWith({ viewTrimOut: 9 });
      fireEvent.click(screen.getByTestId("video-poster-time"));
      expect(onViewChange).toHaveBeenCalledWith({ viewPosterTime: 0 });
    });

    it("video at tiny width shows the poster and loads no video", () => {
      const { container } = renderSheet(FIXTURES.video, 100);
      expect(container.querySelector("video")).toBeNull();
      expect(screen.getByTestId("video-sheet-poster")).toBeTruthy();
    });

    it("font-family writes sample text, size, weight, style and the whole axes map", () => {
      const { onViewChange } = renderSheet(FIXTURES["font-family"], 600, { viewSampleText: "Hello", viewFontSize: 30 });
      const spec = screen.getByTestId("font-sheet-specimen");
      expect(spec.textContent).toBe("Hello");
      expect(spec.style.fontSize).toBe("30px");
      fireEvent.change(screen.getByTestId("font-sheet-size"), { target: { value: "72" } });
      expect(onViewChange).toHaveBeenCalledWith({ viewFontSize: 72 });
      fireEvent.change(screen.getByTestId("font-sheet-axis-wght"), { target: { value: "650" } });
      expect(onViewChange).toHaveBeenCalledWith({ viewAxes: { wght: 650 } });
      fireEvent.click(screen.getByTestId("font-sheet-weight-900"));
      expect(onViewChange).toHaveBeenCalledWith({ viewFontWeight: 900 });
      fireEvent.click(screen.getByTestId("font-sheet-style-italic"));
      expect(onViewChange).toHaveBeenCalledWith({ viewFontStyle: "italic" });
      fireEvent.change(screen.getByTestId("font-sheet-sample-text"), { target: { value: "Abc" } });
      expect(onViewChange).toHaveBeenCalledWith({ viewSampleText: "Abc" });
    });

    it("link writes title and note overrides", () => {
      const { onViewChange } = renderSheet(FIXTURES.link, 600, { viewTitle: "Mine" });
      expect(screen.getByTestId("item-sheet").textContent).toContain("Mine");
      fireEvent.change(screen.getByTestId("link-view-note"), { target: { value: "remember" } });
      expect(onViewChange).toHaveBeenCalledWith({ viewNote: "remember" });
    });

    it("recipe steps through viewStep", () => {
      const { onViewChange } = renderSheet(FIXTURES.recipe, 600);
      expect(screen.getByTestId("recipe-sheet-step").textContent).toContain("Remove silences");
      fireEvent.click(screen.getByTestId("recipe-step-next"));
      expect(onViewChange).toHaveBeenCalledWith({ viewStep: 2 });
      cleanup();
      renderSheet(FIXTURES.recipe, 600, { viewStep: 2 });
      expect(screen.getByTestId("recipe-sheet-step").textContent).toContain("Add captions");
    });

    it("site template switches pages through viewPage and resets viewScroll", () => {
      const item = {
        ...FIXTURES["site-template"],
        payload: {
          ...FIXTURES["site-template"].payload,
          pages: [FIXTURES["site-template"].payload.pages[0]!, { ...FIXTURES["site-template"].payload.pages[0]!, name: "About" }],
        },
      };
      const { onViewChange } = renderSheet(item, 600);
      fireEvent.click(screen.getByTestId("site-sheet-page-1"));
      // One write, so the page change and its scroll reset are one undo step (C2 review WARN 7).
      expect(onViewChange).toHaveBeenCalledWith({ viewPage: 1, viewScroll: 0 });
    });

    it("site template scroll echo does not snap the user's scroll; an outside change restores it", () => {
      const item = FIXTURES["site-template"];
      const onViewChange = vi.fn();
      const { Sheet } = KIND_RENDERERS["site-template"];
      const { rerender } = render(<Sheet item={item} node={nodeFor(item, {})} screenWidth={600} onViewChange={onViewChange} />);
      const box = screen.getByTestId("site-sheet-scroll");
      Object.defineProperty(box, "scrollHeight", { configurable: true, value: 1000 });
      Object.defineProperty(box, "clientHeight", { configurable: true, value: 200 });
      box.scrollTop = 333;
      fireEvent.scroll(box);
      expect(onViewChange).toHaveBeenCalledWith({ viewScroll: 0.42 });
      rerender(<Sheet item={item} node={nodeFor(item, { viewScroll: 0.42 })} screenWidth={600} onViewChange={onViewChange} />);
      expect(box.scrollTop).toBe(333);
      rerender(<Sheet item={item} node={nodeFor(item, { viewScroll: 0.5 })} screenWidth={600} onViewChange={onViewChange} />);
      expect(box.scrollTop).toBe(400);
    });

    it("brand guideline pages through viewPage", () => {
      const item = {
        ...FIXTURES["brand-guideline"],
        payload: { ...FIXTURES["brand-guideline"].payload, pages: [FIXTURES["brand-guideline"].payload.pages[0]!, { ...FIXTURES["brand-guideline"].payload.pages[0]!, label: "Type", page: 2 }] },
      };
      const { onViewChange } = renderSheet(item, 600);
      fireEvent.click(screen.getByTestId("guideline-sheet-next"));
      expect(onViewChange).toHaveBeenCalledWith({ viewPage: 1 });
    });

    it("prompt sheet copies without writing view keys; placeholder shows its state", () => {
      const { writeText } = stubBrowser();
      const { onViewChange } = renderSheet(FIXTURES.prompt, 600);
      fireEvent.click(screen.getByTestId("prompt-sheet-copy"));
      expect(writeText).toHaveBeenCalledWith(FIXTURES.prompt.payload.text);
      expect(onViewChange).not.toHaveBeenCalled();
      cleanup();
      renderSheet({ ...FIXTURES.prompt, payload: { ...FIXTURES.prompt.payload, text: "1", placeholder: true } }, 600);
      expect(screen.getByTestId("prompt-placeholder")).toBeTruthy();
      expect(screen.queryByTestId("prompt-sheet-copy")).toBeNull();
    });
  });

  describe("real library data", () => {
    let items: StashItem[] = [];
    beforeAll(() => {
      items = realItems(2);
    });

    it("renders a sheet for each sampled item at every width and writes only allowed keys", () => {
      stubBrowser();
      expect(items.length).toBeGreaterThan(10);
      for (const item of items) {
        for (const { w, detail } of WIDTHS) {
          const { container, onViewChange, unmount } = renderSheet(item, w);
          const root = sheetRoot(container);
          expect(root.dataset.kind).toBe(item.kind);
          expect(root.dataset.detail).toBe(detail);
          expectAccessibleControls(container, `${item.id} sheet @${w}`);
          expectNoRawSvg(container, `${item.id} sheet @${w}`);
          poke(container);
          expectAllowedWrites(item.kind, onViewChange);
          unmount();
        }
      }
    });
  });
});
