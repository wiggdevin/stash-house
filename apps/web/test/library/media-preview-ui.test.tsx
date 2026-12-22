// Small covers ask for previews; the item's own picture, canvas nodes and the drag-out payload keep the original.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEDIA_PREVIEW_FORMAT, MEDIA_PREVIEW_WIDTHS, mediaUrl, type CanvasItemNode, type StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { makeSummary } from "./_ui";

vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, replace: _r, ...p }: Record<string, unknown>) => <a {...p} /> }));
const { ImageCard, ImageDetail } = await import("@/kinds/image");
const { GifCard } = await import("@/kinds/gif");
const { BoardTile } = await import("@/library/BoardTile");
const { PreviewWidthContext } = await import("@/lib/preview-img");
const { cacheFromSummary } = await import("@/canvas/summary");

afterEach(cleanup);

const original = "/media/library/p/photo.png";
const summary = makeSummary("t1", { title: "Blue hour", cover: { media: { root: "library", path: "p/photo.png" }, width: 2000, height: 1500 } });
const poster = () => screen.getByTestId("card-poster") as HTMLImageElement;

describe("grid tiles", () => {
  it("ask for a preview set sized to the tile, and fall back to the original once, then to the title", () => {
    render(<PreviewWidthContext.Provider value={233.2}><ImageCard summary={summary} size="medium" inView /></PreviewWidthContext.Provider>);
    expect(poster().getAttribute("src")).toBe(`${original}?w=640`);
    expect(poster().getAttribute("srcset")).toBe(MEDIA_PREVIEW_WIDTHS.map((w) => `${original}?w=${w} ${w}w`).join(", "));
    expect([poster().getAttribute("sizes"), poster().dataset.original]).toEqual(["234px", original]);
    fireEvent.error(poster());
    expect([poster().getAttribute("src"), poster().hasAttribute("srcset"), poster().hasAttribute("sizes")]).toEqual([original, false, false]);
    fireEvent.error(poster());
    expect(screen.queryByTestId("card-poster")).toBeNull();
    expect(screen.getByText("Blue hour")).toBeTruthy();
  });

  it("keep GIFs, remote pictures and small originals as they are", () => {
    const gif = makeSummary("g1", { kind: "gif", cover: { media: { root: "library", path: "p/anim.gif" }, width: 800, height: 600 } });
    const remote = makeSummary("r1", { cover: { media: { root: "remote", url: "https://example.test/a.png" }, width: 800, height: 600 } });
    const tiny = makeSummary("s1", { cover: { media: { root: "store", path: "uploads/u_1.png" }, width: 120, height: 90 } });
    for (const [s, Card] of [[gif, GifCard], [remote, ImageCard], [tiny, ImageCard]] as const) {
      const { unmount } = render(<Card summary={s} size="medium" inView={false} />);
      expect([poster().getAttribute("src"), poster().hasAttribute("srcset")]).toEqual([mediaUrl(s.cover!.media), false]);
      unmount();
    }
  });

  it("drag out with the original, not the preview", () => {
    render(<a href="/i/t1"><ImageCard summary={summary} size="medium" inView /></a>);
    const data = new Map<string, string>();
    fireEvent.dragStart(poster(), { dataTransfer: { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types: [] } });
    const abs = new URL(original, window.location.origin).href;
    expect(data.get("DownloadURL")).toBe(`image/png:photo.png:${abs}`);
    expect(data.get("text/html")).toContain(`<img src="${abs}"`);
    expect([...data.values()].join(" ")).not.toContain("?w=");
  });

  it("carry the output version on write-once uploads only; the original and the drag stay unversioned", () => {
    const stored = makeSummary("u1", { title: "Upload", cover: { media: { root: "store", path: `uploads/u_${"d".repeat(32)}.png` }, width: 2000, height: 1500 } });
    render(<><a href="/i/t1"><ImageCard summary={summary} size="medium" inView /></a><ImageCard summary={stored} size="medium" inView /></>);
    const [lib, store] = screen.getAllByTestId("card-poster") as HTMLImageElement[];
    expect([lib!.getAttribute("src"), lib!.getAttribute("srcset")?.includes("v=")]).toEqual([`${original}?w=640`, false]);
    expect([store!.getAttribute("src"), store!.dataset.original]).toEqual([`/media/store/uploads/u_${"d".repeat(32)}.png?w=640&v=${MEDIA_PREVIEW_FORMAT}`, `/media/store/uploads/u_${"d".repeat(32)}.png`]);
    const data = new Map<string, string>();
    fireEvent.dragStart(store!, { dataTransfer: { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", types: [] } });
    expect([...data.values()].join(" ")).not.toMatch(/[?&][wv]=/);
  });

  it("a GIF tile that plays its own GIF shows a still of the first frame until the player starts", () => {
    const gif = makeSummary("g3", { kind: "gif", cover: { media: { root: "library", path: "p/loop.gif" }, width: 800, height: 600 }, playable: { root: "library", path: "p/loop.gif" } });
    render(<GifCard summary={gif} size="medium" inView={false} />);
    expect([poster().getAttribute("src"), poster().dataset.original]).toEqual(["/media/library/p/loop.gif?w=640&still=1", "/media/library/p/loop.gif"]);
  });

  it("start GIF and video players only after the page's load event, so the posters load first", () => {
    const gif = makeSummary("g2", { kind: "gif", cover: { media: { root: "library", path: "p/anim-poster.png" }, width: 800, height: 600 }, playable: { root: "library", path: "p/anim.gif" } });
    const state = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
    try {
      render(<GifCard summary={gif} size="medium" inView />);
      expect(screen.queryByTestId("card-player")).toBeNull();
      expect(poster().getAttribute("src")).toContain("?w=");
      state.mockReturnValue("complete");
      act(() => { window.dispatchEvent(new Event("load")); });
      expect(screen.getByTestId("card-player").getAttribute("src")).toBe("/media/library/p/anim.gif");
    } finally { state.mockRestore(); }
  });

  it("board tiles ask for previews of their cover URL", () => {
    render(<BoardTile board={{ id: "b1", slug: "b1", title: "Board", description: null, cover: null, origin: "user", parentId: null, isPrivate: false, itemCount: 2, createdAt: null, updatedAt: null, coverUrl: original }} />);
    const img = document.querySelector("img")!;
    expect([img.getAttribute("src"), img.dataset.original, img.getAttribute("srcset")?.split(", ")]).toEqual([`${original}?w=320`, original, expect.arrayContaining([`${original}?w=160 160w`])]);
  });
});

describe("originals stay originals", () => {
  it("the item's own picture and canvas node covers use the original", () => {
    const item = { ...FIXTURES.image, cover: { media: { root: "library", path: "p/photo.png" }, width: 2000, height: 1500 } } as Extract<StashItem, { kind: "image" }>;
    const { container } = render(<ImageDetail item={item} />);
    const srcs = [...container.querySelectorAll("img")].map((i) => i.getAttribute("src") ?? "");
    expect(srcs.length).toBeGreaterThan(0);
    expect(srcs.some((s) => s.includes("?w="))).toBe(false);
    expect(container.querySelector("img[srcset]")).toBeNull();
    expect(cacheFromSummary(summary).cover).toBe(original);
  });
});

describe("canvas nodes keep originals", () => {
  const big = { root: "library" as const, path: "p/page.png" };
  const nodeFor = async (display: "card" | "sheet", item: StashItem) => {
    const { createCanvasDoc, LOCAL, ops } = await import("@stash/doc");
    const doc = createCanvasDoc();
    const id = ops.placeItem(doc, { itemId: item.id, itemKind: item.kind, x: 0, y: 0, cache: { title: item.title, width: 400, height: 300 } }, LOCAL);
    return { ...ops.listItemNodes(doc).find((n) => n.id === id)!, display } as CanvasItemNode;
  };
  const show = async (node: CanvasItemNode, item: StashItem | null) => {
    const { CanvasNode } = await import("@/canvas/CanvasNode");
    vi.stubGlobal("fetch", vi.fn(async () => item ? Response.json({ item }) : new Response(null, { status: 404 })));
    return render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><CanvasNode node={node} zoom={6} selected={false} knownSummary={summary} onPointerDown={() => {}} onResizeDown={() => {}} onViewChange={() => {}} /></QueryClientProvider>);
  };
  const noPreviews = (root: ParentNode) => {
    const imgs = [...root.querySelectorAll("img, video")];
    expect(imgs.length).toBeGreaterThan(0);
    for (const el of imgs) {
      expect(el.hasAttribute("srcset"), el.outerHTML).toBe(false);
      expect(`${el.getAttribute("src")} ${el.getAttribute("poster")}`, el.outerHTML).not.toMatch(/[?&]w=/);
    }
  };
  afterEach(() => vi.unstubAllGlobals());

  it("a card node at a large zoom shows the original cover, not a preview", async () => {
    const node = await nodeFor("card", { ...FIXTURES.image, id: "t1" } as StashItem);
    const { container } = await show(node, null);
    await waitFor(() => expect(container.querySelector("[data-testid=card-poster]")).toBeTruthy());
    expect((container.querySelector("[data-testid=card-poster]") as HTMLImageElement).getAttribute("src")).toBe(original);
    noPreviews(container);
  });

  it("a sheet node's page thumbnails are originals too", async () => {
    const page = { media: big, width: 2400, height: 1600 };
    const item = { ...FIXTURES["brand-guideline"], id: "bg1", payload: { ...FIXTURES["brand-guideline"].payload, pages: [{ label: "One", media: page, page: 1 }, { label: "Two", media: page, page: 2 }] } } as StashItem;
    const node = await nodeFor("sheet", item);
    const { container } = await show(node, item);
    await waitFor(() => expect(container.querySelector("[data-testid^=guideline-sheet-thumb]")).toBeTruthy());
    noPreviews(container);
  });
});

describe("native drag-out", () => {
  // The browser fills these itself from the image it drags (its current source, often a preview) before dragstart runs.
  const browserFilled = (img: HTMLImageElement, link?: string) => {
    const data = new Map<string, string>([["text/uri-list", link ?? `${window.location.origin}${img.getAttribute("src")}`], ["text/plain", link ?? `${window.location.origin}${img.getAttribute("src")}`]]);
    return { data, dataTransfer: { setData: (k: string, v: string) => data.set(k, v), getData: (k: string) => data.get(k) ?? "", clearData: (k?: string) => (k ? data.delete(k) : data.clear()), get types() { return [...data.keys()]; } } };
  };

  it("an unlinked tile hands out the original in every URL slot", () => {
    render(<ImageCard summary={summary} size="medium" inView />);
    const { data, dataTransfer } = browserFilled(poster());
    expect(data.get("text/uri-list")).toContain("?w=");
    fireEvent.dragStart(poster(), { dataTransfer });
    const abs = new URL(original, window.location.origin).href;
    expect([data.get("text/uri-list"), data.get("text/plain")]).toEqual([abs, abs]);
    expect([...data.values()].join(" ")).not.toContain("?w=");
  });

  it("a linked tile hands out the original picture, and keeps the in-app item payload", () => {
    render(<a href="/i/t1" onDragStart={(e) => e.dataTransfer.setData("application/x-stash-item", JSON.stringify({ id: "t1" }))}><ImageCard summary={summary} size="medium" inView /></a>);
    const link = new URL("/i/t1", window.location.origin).href, { data, dataTransfer } = browserFilled(poster(), link);
    fireEvent.dragStart(poster(), { dataTransfer });
    const abs = new URL(original, window.location.origin).href;
    expect(data.get("text/uri-list")).toBe(abs);
    expect(data.get("application/x-stash-item")).toBe(JSON.stringify({ id: "t1" }));
    expect([...data.values()].join(" ")).not.toContain("?w=");
  });
});
