import { act, cleanup, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeSummary, wrap } from "./_ui";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { MasonryGrid } = await import("@/library/MasonryGrid");
const items = Array.from({ length: 60 }, (_, i) => makeSummary(`i${i}`));

let gridTop = 900, gridWidth = 1000;
const observers: { cb: () => void; targets: Element[] }[] = [];
const setScroll = (y: number) => { Object.defineProperty(window, "scrollY", { configurable: true, value: y }); window.dispatchEvent(new Event("scroll")); };
const mounted = () => screen.queryAllByTestId("grid-tile").map((t) => t.dataset.itemId);

beforeAll(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("fetch", async () => Response.json({ itemIds: [] }));
  vi.stubGlobal("ResizeObserver", class {
    me: { cb: () => void; targets: Element[] };
    constructor(cb: () => void) { observers.push((this.me = { cb, targets: [] })); }
    observe(t: Element) { this.me.targets.push(t); }
    unobserve() {}
    disconnect() { this.me.targets = []; }
  });
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if ((this as HTMLElement).dataset?.testid === "masonry-grid") {
      const top = gridTop - window.scrollY;
      return { x: 0, y: top, top, left: 0, width: gridWidth, height: 4000, right: gridWidth, bottom: top + 4000, toJSON: () => ({}) } as DOMRect;
    }
    return real.call(this);
  });
});
afterAll(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("MasonryGrid page offset", () => {
  it("remeasures when content above grows and avoids scrolling the reader down when width changes", async () => {
    setScroll(0);
    render(wrap(<MasonryGrid items={items} trackOrder={false} />));
    expect(mounted()).toContain("i0");
    gridTop = 2769;
    act(() => { for (const o of observers) if (o.targets.some((t) => !(t as HTMLElement).dataset?.testid)) o.cb(); });
    await act(async () => { setScroll(2769); await new Promise((r) => setTimeout(r, 10)); });
    expect(mounted()).toContain("i0");

    cleanup(); gridTop = 900; gridWidth = 960; observers.length = 0; setScroll(0);
    const scrollTo = vi.fn(); vi.stubGlobal("scrollTo", scrollTo);
    render(wrap(<MasonryGrid items={items} trackOrder={false} />));
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    gridTop = 2769; gridWidth = 1000;
    await act(async () => { for (const o of observers) o.cb(); await new Promise((r) => setTimeout(r, 10)); });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("uses the real page width when wide content has stretched a phone's innerWidth", () => {
    cleanup(); setScroll(0);
    vi.stubGlobal("innerWidth", 1388);
    vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(390);
    render(wrap(<MasonryGrid items={items} trackOrder={false} />));
    expect(screen.getByTestId("masonry-grid").dataset.columns).toBe("4");
  });
});
