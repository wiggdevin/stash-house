/**
 * Spec 3B1 review: a grid that has already measured its page offset (the board grid, whose answer came first) must
 * measure again when content above it grows without resizing it (the "More like this" grid answering later).
 * Otherwise it virtualises from the old offset and the top of the grid is blank when scrolled to.
 * jsdom has no layout: the grid's rect, the scroll position and ResizeObserver are stubbed.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AnchorHTMLAttributes } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ItemSummary } from "@stash/schema";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, scroll: _scroll, prefetch: _prefetch, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { MasonryGrid } = await import("@/library/MasonryGrid");

const items: ItemSummary[] = Array.from({ length: 60 }, (_, i) => ({
  id: `i${i}`,
  kind: "image",
  title: `Tile ${i}`,
  summary: null,
  tags: [],
  colors: [],
  boards: [],
  cover: null,
  playable: null,
  source: "example",
  sourceUrl: null,
  packetType: null,
  assetCount: 0,
  typefaces: [],
  hasPrompt: false,
  commercialUse: false,
  origin: "library",
}));

/** Document-space top of the grid; the page above it "grows" by changing this. */
let gridTop = 900;
let gridWidth = 1000;
const observers: { cb: () => void; targets: Element[] }[] = [];

function setScroll(y: number) {
  Object.defineProperty(window, "scrollY", { configurable: true, value: y });
  window.dispatchEvent(new Event("scroll"));
}

beforeAll(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("fetch", async () => Response.json({ itemIds: [] }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      me: { cb: () => void; targets: Element[] };
      constructor(cb: () => void) {
        observers.push((this.me = { cb, targets: [] }));
      }
      observe(t: Element) {
        this.me.targets.push(t);
      }
      unobserve() {}
      disconnect() {
        this.me.targets = [];
      }
    },
  );
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if ((this as HTMLElement).dataset?.testid === "masonry-grid") {
      const top = gridTop - window.scrollY;
      return { x: 0, y: top, top, left: 0, width: gridWidth, height: 4000, right: gridWidth, bottom: top + 4000, toJSON: () => ({}) } as DOMRect;
    }
    return real.call(this);
  });
});
afterAll(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mounted = () => screen.queryAllByTestId("grid-tile").map((t) => t.dataset.itemId);

describe("MasonryGrid page offset", () => {
  it("measures again when content above it grows, so the grid's top is drawn when scrolled to", async () => {
    setScroll(0);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MasonryGrid items={items} trackOrder={false} />
      </QueryClientProvider>,
    );
    // The board grid answered first and measured itself 900 px down: its first tiles mount.
    expect(mounted()).toContain("i0");

    // The "More like this" section answers and pushes the grid down to 2,769 px. The grid's own size is unchanged;
    // only the page content resizes.
    gridTop = 2769;
    act(() => {
      for (const o of observers) if (o.targets.some((t) => !(t as HTMLElement).dataset?.testid)) o.cb();
    });

    // Scroll to the grid's top: its first row must be mounted (with the old offset it starts 1,869 px lower).
    await act(async () => {
      setScroll(2769);
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(mounted()).toContain("i0");
  });

  it("does not scroll the reader down to the grid when it moves and changes width while they are above it", async () => {
    cleanup();
    gridTop = 900;
    gridWidth = 960; // the item modal's first measure is taken mid scale-in
    observers.length = 0;
    setScroll(0);
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <MasonryGrid items={items} trackOrder={false} />
      </QueryClientProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    // Content above grows and the grid gets its true width in the same re-measure.
    gridTop = 2769;
    gridWidth = 1000;
    await act(async () => {
      for (const o of observers) o.cb();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
