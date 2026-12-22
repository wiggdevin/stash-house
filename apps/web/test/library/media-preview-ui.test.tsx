// Small covers ask for previews; the item's own picture, canvas nodes and the drag-out payload keep the original.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mediaUrl, type StashItem } from "@stash/schema";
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
    expect(poster().getAttribute("srcset")).toBe([160, 320, 640, 960, 1280].map((w) => `${original}?w=${w} ${w}w`).join(", "));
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
