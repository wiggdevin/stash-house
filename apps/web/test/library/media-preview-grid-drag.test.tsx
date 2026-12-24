// A tile dragged out of the real masonry grid hands out its original, never the preview it shows. The grid's link has
// no drag handler of its own: the payload is the browser's own link data, with the picture's URLs replaced.
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeBoard, makeSummary, wrap } from "./_ui";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { SmartPicks } = await import("@/library/boards/Smart");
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
afterEach(cleanup);
afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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

it("gives an untitled tile one named touch menu that holds every action", async () => {
  render(wrap(<MasonryGrid items={[makeSummary("t2", { title: "" })]} trackOrder={false} />));
  const menu = await screen.findByRole("button", { name: "Actions for t2" }), row = screen.getByTestId("save-button").parentElement!;
  expect([...menu.classList]).toEqual(expect.arrayContaining(["hidden", "pointer-coarse:inline-flex", "pointer-coarse:opacity-100"]));
  expect(row.classList.contains("pointer-coarse:hidden")).toBe(true);
  fireEvent.click(menu);
  const panel = within(screen.getByRole("dialog", { name: "Item actions" }));
  for (const id of ["save-button", "place-on-canvas", "favorite-t2"]) expect(panel.getByTestId(id)).toBeTruthy();
});

it("offers Pin and Exclude in the touch menu of a smart board's tile", async () => {
  const smart = { board: makeBoard("s", "Study", { kind: "smart" }), rule: { q: "mist" }, pins: [], excludes: [], semantic: "none" };
  vi.stubGlobal("fetch", async (url: string) => Response.json(url.includes("smart") ? smart : { itemIds: [] }));
  render(wrap(<SmartPicks id="s"><MasonryGrid items={[makeSummary("t3")]} trackOrder={false} /></SmartPicks>));
  const hover = await screen.findByRole("button", { name: "Pin" });
  expect(hover.closest(".pointer-coarse\\:hidden")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Actions for Tile t3" }));
  const panel = within(screen.getByRole("dialog", { name: "Tile t3" }));
  for (const name of ["Pin", "Exclude from board"]) expect(panel.getByRole("button", { name })).toBeTruthy();
});
