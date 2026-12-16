import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mediaUrl, type ItemSummary } from "@stash/schema";
import type { TileSize } from "@/contracts";
import {
  FIXTURES,
  ITEM_KINDS,
  KIND_RENDERERS,
  expectAccessibleControls,
  expectNoFallback,
  expectNoRawSvg,
  kindsIn,
  realSample,
  stubBrowser,
  summaryOf,
} from "./helpers";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderCard(summary: ItemSummary, size: TileSize = "medium", inView = true) {
  const { Card } = KIND_RENDERERS[summary.kind];
  return render(<Card summary={summary} size={size} inView={inView} />);
}

function cardRoot(container: HTMLElement) {
  const roots = container.querySelectorAll<HTMLElement>("[data-testid='item-card']");
  expect(roots).toHaveLength(1);
  return roots[0]!;
}

describe("cards", () => {
  it("no registry entry is still the fallback", () => {
    expectNoFallback("Card");
    for (const k of ITEM_KINDS) expect(KIND_RENDERERS[k].kind).toBe(k);
  });

  describe.each(ITEM_KINDS)("fixture %s", (kind) => {
    it.each(["small", "medium", "large"] as const)("renders from the summary alone at %s, with no fetch", (size) => {
      const { fetchSpy } = stubBrowser();
      const summary = summaryOf(FIXTURES[kind]);
      const { container } = renderCard(summary, size, true);
      const root = cardRoot(container);
      expect(root.dataset.kind).toBe(kind);
      expect(fetchSpy).not.toHaveBeenCalled();
      expectAccessibleControls(container, `${kind} card`);
      expectNoRawSvg(container, `${kind} card`);
    });

    it("renders with a cover image (poster first)", () => {
      const cover = { media: { root: "library" as const, path: "packets/fonts/geist/assets/specimen.png" }, width: 1600, height: 1200 };
      const summary = summaryOf(FIXTURES[kind], { cover });
      const { container } = renderCard(summary, "large", false);
      cardRoot(container);
      const imgs = [...container.querySelectorAll("img")].map((i) => i.getAttribute("src"));
      if (kind !== "palette") expect(imgs).toContain(mediaUrl(cover.media));
    });
  });

  describe("autoplay only in view", () => {
    const cover = { media: { root: "library" as const, path: "media/savee/x.jpg" }, width: 640, height: 640 };
    const playable = { root: "library" as const, path: "media/savee/x.mp4" };

    it.each(["video", "motion", "gif", "site-template"] as const)("%s mounts the playable only when inView", (kind) => {
      const summary = summaryOf(FIXTURES[kind], { cover, playable });
      const off = renderCard(summary, "medium", false);
      expect(off.container.innerHTML).not.toContain(mediaUrl(playable));
      expect(off.container.querySelector("[data-testid='card-poster']")?.getAttribute("src")).toBe(mediaUrl(cover.media));
      cleanup();
      const on = renderCard(summary, "medium", true);
      const player = on.container.querySelector("[data-testid='card-player']");
      expect(player?.getAttribute("src")).toBe(mediaUrl(playable));
      if (player?.tagName === "VIDEO") {
        expect((player as HTMLVideoElement).muted).toBe(true);
        expect(player.hasAttribute("loop")).toBe(true);
      }
    });

    it("shows the title when a poster failed before hydration", () => {
      const complete = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
      try {
        const summary = summaryOf(FIXTURES.image, { cover });
        expect(renderCard(summary).getByText(summary.title)).toBeTruthy();
      } finally {
        complete.mockRestore();
      }
    });

    it("replaces a failed poster with the title and retries a new cover", () => {
      const summary = summaryOf(FIXTURES.image, { cover });
      const tile = renderCard(summary);
      fireEvent.error(tile.getByTestId("card-poster"));
      expect(tile.queryByTestId("card-poster")).toBeNull();
      expect(tile.getByText(summary.title)).toBeTruthy();
      const next = { ...cover, media: { ...cover.media, path: "media/savee/new.jpg" } };
      const { Card } = KIND_RENDERERS.image;
      tile.rerender(<Card summary={{ ...summary, cover: next }} size="medium" inView />);
      expect(tile.getByTestId("card-poster").getAttribute("src")).toBe(mediaUrl(next.media));
    });

    it("video tiles carry the Savee VIDEO chip at a smaller size on phones", () => {
      const { container } = renderCard(summaryOf(FIXTURES.video, { cover, playable }), "medium", false);
      const chip = container.querySelector("[data-testid='tile-chip']");
      expect(chip?.textContent).toMatch(/video/i);
      expect(chip?.classList.contains("max-sm:h-4")).toBe(true);
    });

    it("never serves a raw svg cover", () => {
      const svg = summaryOf(FIXTURES.image, { cover: { media: { root: "library", path: "packets/x/logo.svg" }, width: 100, height: 100 } });
      const { container } = renderCard(svg);
      expectNoRawSvg(container, "svg cover");
    });
  });

  describe("real library data", () => {
    let sample: ItemSummary[] = [];
    beforeAll(() => {
      sample = realSample(4);
    });

    it("samples every packet type in the data home", () => {
      expect(sample.length).toBeGreaterThan(20);
      const kinds = kindsIn(sample);
      for (const k of ["image", "video", "font-family", "design-kit", "motion", "brand-guideline", "site-template"] as const) {
        expect(kinds.has(k), `real data has ${k}`).toBe(true);
      }
    });

    it("renders a card for each sampled summary with no fetch", () => {
      const { fetchSpy } = stubBrowser();
      for (const s of sample) {
        const { container, unmount } = renderCard(s, "medium", false);
        const root = cardRoot(container);
        expect(root.dataset.kind).toBe(s.kind);
        expectAccessibleControls(container, `${s.id} card`);
        expectNoRawSvg(container, `${s.id} card`);
        if (s.playable) expect(container.innerHTML).not.toContain(mediaUrl(s.playable));
        unmount();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
