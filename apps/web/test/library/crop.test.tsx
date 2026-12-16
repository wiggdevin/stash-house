import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AnchorHTMLAttributes } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageItem, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { ItemDetail } from "@/library/ItemDetail";
import { ItemModal } from "@/library/ItemModal";
import { hideToast, Toaster } from "@/library/Toast";
import { gridOrder } from "@/library/stores";
import { adjust, between, pixelAt, saveCrop, validBox } from "@/library/crop";

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => location.pathname, useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({
  default: ({ replace: _, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { replace?: boolean }) => <a {...props} />,
}));

const source: ImageItem = {
  ...FIXTURES.image, id: "source #1", title: "Field Notes",
  payload: { media: { root: "store", path: "test/field notes.jpg" }, width: 800, height: 1200 },
};
const size = { sourceWidth: 1200, sourceHeight: 800 };
const region = { x: 720, y: 80, width: 360, height: 400 };
const crop: ImageItem = {
  ...source, id: "crop #2", title: "Detail",
  payload: { media: { root: "store", path: "test/detail.png" }, width: 360, height: 400 },
  provenance: {
    ...source.provenance, origin: "derived", derivedFrom: { itemId: source.id, part: null },
    sourceMeta: { crop: { ...region, ...size } },
  },
};
const board = {
  id: "writable", title: "Posters", slug: "posters", origin: "user", itemCount: 0,
  isPrivate: false, parentId: null, cover: null, description: null, createdAt: null, updatedAt: null,
};
const post = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const success = () => Response.json({ item: crop }, { status: 201 });
const remote: ImageItem = { ...source, payload: { ...source.payload, media: { root: "remote", url: "https://example.invalid/image.jpg" } } };

beforeEach(() => {
  window.history.replaceState(null, "", "/w/art/i/source");
  gridOrder.set(["before", source.id, "after"]);
  post.mockReset().mockImplementation(async () => success());
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") return post(url, init);
    if (url.endsWith("/favorites")) return Response.json({ itemIds: [] });
    if (url.endsWith("/boards")) return Response.json({ boards: [board, { ...board, id: "read-only", title: "Archive", origin: "library" }] });
    throw new Error(`Unexpected URL ${url}`);
  });
  vi.stubGlobal("PointerEvent", class extends MouseEvent {
    pointerId: number;
    pointerType: string;
    constructor(type: string, init: PointerEventInit) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? "mouse";
    }
  });
});

afterEach(() => {
  cleanup();
  hideToast();
  vi.restoreAllMocks();
  gridOrder.set([]);
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function detail(item: StashItem = source, modal = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (current: StashItem) => (
    <QueryClientProvider client={client}>
      <Toaster />
      {modal ? <ItemModal item={current} boards={[]} /> : <ItemDetail item={current} boards={[]} mode="page" />}
    </QueryClientProvider>
  );
  const view = render(tree(item));
  return (next: StashItem) => view.rerender(tree(next));
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const editor = () => within(screen.getByRole("dialog", { name: "Crop image" }));

function openEditor() {
  button("Crop").focus();
  fireEvent.click(button("Crop"));
  const image = editor().getByRole("img") as HTMLImageElement;
  Object.defineProperties(image, {
    naturalWidth: { value: size.sourceWidth }, naturalHeight: { value: size.sourceHeight },
    setPointerCapture: { value: vi.fn() },
    getBoundingClientRect: { value: () => new DOMRect(10, 30, 300, 200) },
  });
  fireEvent.load(image);
  return image;
}

function draw(image: HTMLImageElement) {
  fireEvent.pointerDown(image, { pointerId: 7, pointerType: "touch", clientX: 280, clientY: 150 });
  fireEvent.pointerMove(image, { pointerId: 7, clientX: 210, clientY: 70 });
  expect(button("Save crop").disabled).toBe(true);
  fireEvent.pointerUp(image, { pointerId: 7, clientX: 190, clientY: 50 });
}

describe("crop geometry", () => {
  it("rounds endpoints, clamps captured drags and rejects a collapsed viewport", () => {
    const rect = new DOMRect(20, 15, 333, 222);
    const a = pixelAt({ clientX: 119, clientY: 50 }, rect, size)!;
    const b = pixelAt({ clientX: 401, clientY: -20 }, rect, size)!;
    expect(between(a, b)).toEqual({ x: 357, y: 0, width: 843, height: 126 });
    expect(between(a, b)).toEqual(between(b, a));
    expect(pixelAt({ clientX: 0, clientY: 0 }, new DOMRect(), size)).toBeNull();
  });

  it("bounds keyboard moves and resizing to the natural image", () => {
    const corner = { x: 1196, y: 796, width: 4, height: 4 };
    expect(adjust(corner, size, "ArrowRight", false)).toEqual(corner);
    expect(adjust(corner, size, "ArrowUp", true)).toEqual(corner);
    expect(adjust(corner, size, "ArrowRight", true)).toEqual(corner);
  });

  it("never sends empty, fractional, overflow, negative or non-finite bounds", async () => {
    for (const change of [{ x: -1 }, { y: 401 }, { width: 0 }, { width: 3 }, { height: 2 }, { height: -1 }, { width: 481 }, { x: 1.25 }, { y: NaN }]) {
      await expect(saveCrop(source, size, { ...region, ...change }, "", new AbortController().signal)).rejects.toThrow();
    }
    expect(validBox(region, { ...size, sourceWidth: 1200.5 })).toBe(false);
    await expect(saveCrop(remote, size, region, "", new AbortController().signal)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("linked image crop", () => {
  it("posts oriented, off-centre pixels to the scoped endpoint and opens the linked detail", async () => {
    const show = detail();
    const image = openEditor();
    expect(image.getAttribute("src")).toBe("/w/art/media/store/test/field%20notes.jpg");
    draw(image);
    expect(image.setPointerCapture).toHaveBeenCalledWith(7);
    expect((image.nextElementSibling as HTMLElement).style).toMatchObject({ left: "60%", top: "10%", width: "30%", height: "50%" });
    expect(editor().getByText("360 × 400 px · X 720 · Y 80")).toBeTruthy();
    fireEvent.click(button("Save crop"));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/w/art/i/crop%20%232", { scroll: false }));
    expect(post).toHaveBeenCalledOnce();
    const [url, init] = post.mock.calls[0]!;
    expect(url).toBe("/api/w/art/items/source%20%231/crop");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(init.body))).toEqual({ ...region, ...size, sourceUpdatedAt: null });
    expect(screen.queryByRole("dialog")).toBeNull();
    show(crop);
    expect(screen.getByRole("link", { name: "Open original" }).getAttribute("href")).toBe("/w/art/i/source%20%231");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("allows one user board and includes the exact source version", async () => {
    const updatedAt = "2026-12-11T12:00:00Z";
    detail({ ...source, updatedAt, payload: { ...source.payload, media: { root: "library", path: "test/field.jpg" } } }, true);
    const image = openEditor();
    expect(image.getAttribute("src")).toBe("/w/art/media/library/test/field.jpg");
    await editor().findByRole("option", { name: "Posters" });
    expect(editor().queryByRole("option", { name: "Archive" })).toBeNull();
    fireEvent.change(editor().getByRole("combobox"), { target: { value: board.id } });
    draw(image);
    fireEvent.click(button("Save crop"));
    await waitFor(() => expect(router.replace).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog", { name: "Crop image" })).toBeNull();
    expect(screen.getByTestId("item-modal")).toBeTruthy();
    expect(JSON.parse(String(post.mock.calls[0]![1].body))).toEqual({ ...region, ...size, sourceUpdatedAt: updatedAt, boardId: board.id });
  });

  it("keeps keyboard edits, reset and Escape in the crop dialog and restores focus", () => {
    detail(source, true);
    const image = openEditor();
    const selection = editor().getByRole("group");
    expect(document.activeElement).toBe(selection);
    draw(image);
    fireEvent.keyDown(selection, { key: "ArrowRight" });
    fireEvent.keyDown(selection, { key: "ArrowUp", shiftKey: true });
    expect(editor().getByText("360 × 399 px · X 721 · Y 80")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "ArrowLeft" });
    fireEvent.keyDown(document.body, { key: "s" });
    expect(screen.queryByTestId("save-dialog")).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    fireEvent.click(button("Reset"));
    expect(editor().getByText("900 × 600 px · X 150 · Y 100")).toBeTruthy();
    fireEvent.keyDown(selection, { key: "Escape" });
    expect(document.activeElement).toBe(button("Crop"));
    expect(router.back).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(router.back).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  });

  it("rejects a line, restores a cancelled drag and lets Cancel leave without saving", () => {
    detail();
    const image = openEditor();
    draw(image);
    fireEvent.pointerDown(image, { clientX: 50, clientY: 75 });
    fireEvent.pointerCancel(image);
    expect(editor().getByText("360 × 400 px · X 720 · Y 80")).toBeTruthy();
    fireEvent.pointerDown(image, { clientX: 50, clientY: 75 });
    fireEvent.pointerUp(image, { clientX: 50, clientY: 95 });
    expect(button("Save crop").disabled).toBe(true);
    fireEvent.click(button("Cancel"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("preserves the selection on stale or malformed responses and blocks double submission", async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    post.mockResolvedValueOnce(Response.json({ error: "Source changed" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ item: source }, { status: 201 }));
    detail();
    draw(openEditor());
    const save = button("Save crop");
    fireEvent.click(save);
    fireEvent.click(save);
    expect(post).toHaveBeenCalledOnce();
    expect((await screen.findByRole("alert")).textContent).toBe("Source changed");
    expect(editor().getByText("360 × 400 px · X 720 · Y 80")).toBeTruthy();
    expect(save.disabled).toBe(false);
    invalidate.mockClear();
    fireEvent.click(save);
    await screen.findByText(/Could not confirm/);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["items"] });
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("reports a late save and refreshes the library without navigating away from the updated source", async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    let resolve!: (value: Response) => void;
    post.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const show = detail();
    draw(openEditor());
    fireEvent.click(button("Save crop"));
    show({ ...source, updatedAt: "newer" });
    await act(async () => resolve(success()));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["items"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["saves"] });
    expect(screen.getByRole("link", { name: "Open crop" }).getAttribute("href")).toBe("/w/art/i/crop%20%232");
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers no crop for remote pixels, raw SVG or moving media, and blocks saving broken images", () => {
    const show = detail(remote);
    expect(screen.queryByRole("button", { name: "Crop" })).toBeNull();
    show({ ...source, payload: { ...source.payload, media: { root: "store", path: "raw.svg" } } });
    expect(screen.queryByRole("button", { name: "Crop" })).toBeNull();
    show({ ...source, payload: { ...source.payload, media: { root: "store", path: "photo.avif" } } });
    expect(screen.queryByRole("button", { name: "Crop" })).toBeNull();
    show(FIXTURES.gif);
    expect(screen.queryByRole("button", { name: "Crop" })).toBeNull();
    show(source);
    fireEvent.click(button("Crop"));
    expect(button("Save crop").disabled).toBe(true);
    fireEvent.error(editor().getByRole("img"));
    expect(editor().getByRole("alert").textContent).toMatch(/load the original/);
    expect(button("Save crop").disabled).toBe(true);
  });
});
