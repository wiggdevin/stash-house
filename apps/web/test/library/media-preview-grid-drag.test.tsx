// A tile dragged out of the real masonry grid hands out its original, never the preview it shows. The grid's link has
// no drag handler of its own: the payload is the browser's own link data, with the picture's URLs replaced.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeSummary, wrap } from "./_ui";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { MasonryGrid } = await import("@/library/MasonryGrid");

beforeAll(() => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  vi.stubGlobal("fetch", async () => Response.json({ itemIds: [] }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const real = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if ((this as HTMLElement).dataset?.testid === "masonry-grid") return { x: 0, y: 0, top: 0, left: 0, width: 1000, height: 4000, right: 1000, bottom: 4000, toJSON: () => ({}) } as DOMRect;
    return real.call(this);
  });
});
afterAll(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("dragging a tile out of the masonry grid", () => {
  it("hands out the original picture in every picture slot, and leaves the link's own text alone", async () => {
    const item = makeSummary("t1", { title: "Blue hour", cover: { media: { root: "library", path: "p/photo.png" }, width: 2000, height: 1500 } });
    render(wrap(<MasonryGrid items={[item]} trackOrder={false} />));
    const link = await screen.findByTestId("grid-tile-link", undefined, { timeout: 10_000 }) as HTMLAnchorElement, img = link.querySelector("[data-testid=card-poster]") as HTMLImageElement;
    expect(img.getAttribute("src")).toContain("?w=");
    // What the browser fills from the dragged link and its picture before dragstart runs.
    const data = new Map<string, string>([["text/uri-list", link.href], ["text/plain", link.href], ["text/html", `<a href="${link.href}"><img src="${img.src}"></a>`]]);
    const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", clearData: (k?: string) => (k ? data.delete(k) : data.clear()), get types() { return [...data.keys()]; } };
    fireEvent.dragStart(img, { dataTransfer });
    const abs = new URL("/media/library/p/photo.png", window.location.origin).href;
    expect(data.get("DownloadURL")).toBe(`image/png:photo.png:${abs}`);
    expect(data.get("text/uri-list")).toBe(abs);
    expect(data.get("text/plain")).toBe(link.href);
    expect(data.get("text/html")).toBe(`<a href="${link.href}"><img src="${abs}" alt="Blue hour"></a>`);
    expect([...data.values()].join(" ")).not.toContain("?w=");
  });
});
