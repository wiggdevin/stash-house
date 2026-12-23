import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageItem, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { ItemDetail } from "@/library/ItemDetail";
import { ItemModal } from "@/library/ItemModal";
import { hideToast, Toaster } from "@/library/Toast";
import { gridOrder } from "@/library/stores";
import { adjust, between, pixelAt, saveCrop, validBox } from "@/library/crop";
import { makeBoard, qc, wrap } from "./_ui";

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), back: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => location.pathname, useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ replace: _r, ...p }: Record<string, unknown>) => <a {...p} /> }));

const source: ImageItem = { ...FIXTURES.image, id: "source #1", title: "Field Notes", payload: { media: { root: "store", path: "test/field notes.jpg" }, width: 800, height: 1200 } };
const size = { sourceWidth: 1200, sourceHeight: 800 }, region = { x: 720, y: 80, width: 360, height: 400 };
const crop: ImageItem = { ...source, id: "crop #2", title: "Detail", payload: { media: { root: "store", path: "test/detail.png" }, width: 360, height: 400 }, provenance: { ...source.provenance, origin: "derived", derivedFrom: { itemId: source.id, part: null }, sourceMeta: { crop: { ...region, ...size } } } };
const board = makeBoard("writable", "Posters", { slug: "posters" });
const remote: ImageItem = { ...source, payload: { ...source.payload, media: { root: "remote", url: "https://example.invalid/image.jpg" } } };
const post = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const success = () => Response.json({ item: crop }, { status: 201 });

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
    pointerId: number; pointerType: string;
    constructor(type: string, init: PointerEventInit) { super(type, init); this.pointerId = init.pointerId ?? 1; this.pointerType = init.pointerType ?? "mouse"; }
  });
});
afterEach(() => { cleanup(); hideToast(); vi.restoreAllMocks(); gridOrder.set([]); window.history.replaceState(null, "", "/"); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function detail(item: StashItem = source, modal = false) {
  const client = qc();
  const tree = (cur: StashItem) => wrap(<><Toaster />{modal ? <ItemModal item={cur} boards={[]} /> : <ItemDetail item={cur} boards={[]} mode="page" />}</>, client);
  const view = render(tree(item));
  return (next: StashItem) => view.rerender(tree(next));
}
const btn = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const editor = () => within(screen.getByRole("dialog", { name: "Crop image" }));
function openEditor() {
  fireEvent.click(btn("More"));
  btn("Crop").focus(); fireEvent.click(btn("Crop"));
  const img = editor().getByRole("img") as HTMLImageElement;
  Object.defineProperties(img, { naturalWidth: { value: size.sourceWidth }, naturalHeight: { value: size.sourceHeight }, setPointerCapture: { value: vi.fn() }, getBoundingClientRect: { value: () => new DOMRect(10, 30, 300, 200) } });
  fireEvent.load(img); return img;
}
function draw(img: HTMLImageElement) {
  fireEvent.pointerDown(img, { pointerId: 7, pointerType: "touch", clientX: 280, clientY: 150 });
  fireEvent.pointerMove(img, { pointerId: 7, clientX: 210, clientY: 70 });
  expect(btn("Save crop").disabled).toBe(true);
  fireEvent.pointerUp(img, { pointerId: 7, clientX: 190, clientY: 50 });
}

describe("crop geometry & validation", () => {
  it("clamps/rounds drags, bounds keyboard steps, and rejects invalid boxes or remote sources", async () => {
    const a = pixelAt({ clientX: 119, clientY: 50 }, new DOMRect(20, 15, 333, 222), size)!, b = pixelAt({ clientX: 401, clientY: -20 }, new DOMRect(20, 15, 333, 222), size)!;
    expect([between(a, b), between(b, a), pixelAt({ clientX: 0, clientY: 0 }, new DOMRect(), size)]).toEqual([{ x: 357, y: 0, width: 843, height: 126 }, { x: 357, y: 0, width: 843, height: 126 }, null]);
    const corner = { x: 1196, y: 796, width: 4, height: 4 };
    expect([adjust(corner, size, "ArrowRight", false), adjust(corner, size, "ArrowUp", true), adjust(corner, size, "ArrowRight", true)]).toEqual([corner, corner, corner]);
    for (const c of [{ x: -1 }, { y: 401 }, { width: 0 }, { width: 3 }, { height: 2 }, { height: -1 }, { width: 481 }, { x: 1.25 }, { y: NaN }]) await expect(saveCrop(source, size, { ...region, ...c }, "", new AbortController().signal)).rejects.toThrow();
    expect(validBox(region, { ...size, sourceWidth: 1200.5 })).toBe(false);
    await expect(saveCrop(remote, size, region, "", new AbortController().signal)).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe("linked image crop UI", () => {
  it("posts oriented pixels, opens linked crop, supports board selection with sourceUpdatedAt, and handles keyboard/cancel", async () => {
    const show = detail(), img = openEditor();
    expect(img.getAttribute("src")).toBe("/w/art/media/store/test/field%20notes.jpg");
    draw(img);
    expect(img.setPointerCapture).toHaveBeenCalledWith(7);
    expect((img.nextElementSibling as HTMLElement).style).toMatchObject({ left: "60%", top: "10%", width: "30%", height: "50%" });
    expect(img.nextElementSibling!.classList.contains("theme-dark")).toBe(true);
    expect(editor().getByText("360 × 400 px · X 720 · Y 80")).toBeTruthy();
    fireEvent.click(btn("Save crop"));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/w/art/i/crop%20%232", { scroll: false }));
    expect([post.mock.calls[0]![0], post.mock.calls[0]![1].headers, JSON.parse(String(post.mock.calls[0]![1].body))]).toEqual(["/api/w/art/items/source%20%231/crop", { "content-type": "application/json" }, { ...region, ...size, sourceUpdatedAt: null }]);
    show(crop); fireEvent.click(btn("More"));
    expect(screen.getByRole("link", { name: "Open original" }).getAttribute("href")).toBe("/w/art/i/source%20%231");

    cleanup(); post.mockClear(); router.replace.mockClear();
    const updatedAt = "2026-12-11T12:00:00Z";
    detail({ ...source, updatedAt, payload: { ...source.payload, media: { root: "library", path: "test/field.jpg" } } }, true);
    const img2 = openEditor();
    expect(img2.getAttribute("src")).toBe("/w/art/media/library/test/field.jpg");
    await editor().findByRole("option", { name: "Posters" });
    expect(editor().queryByRole("option", { name: "Archive" })).toBeNull();
    fireEvent.change(editor().getByRole("combobox"), { target: { value: board.id } });
    draw(img2); fireEvent.click(btn("Save crop"));
    await waitFor(() => expect(router.replace).toHaveBeenCalledOnce());
    expect([screen.queryByRole("dialog", { name: "Crop image" }), !!screen.getByTestId("item-modal"), JSON.parse(String(post.mock.calls[0]![1].body))]).toEqual([null, true, { ...region, ...size, sourceUpdatedAt: updatedAt, boardId: board.id }]);

    cleanup(); post.mockClear(); router.replace.mockClear();
    detail(source, true);
    const img3 = openEditor(), sel = editor().getByRole("group");
    expect(document.activeElement).toBe(sel);
    draw(img3);
    fireEvent.keyDown(sel, { key: "ArrowRight" }); fireEvent.keyDown(sel, { key: "ArrowUp", shiftKey: true });
    expect(editor().getByText("360 × 399 px · X 721 · Y 80")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "ArrowLeft" }); fireEvent.keyDown(document.body, { key: "s" });
    expect([screen.queryByTestId("save-dialog"), router.replace.mock.calls.length]).toEqual([null, 0]);
    fireEvent.click(btn("Reset")); expect(editor().getByText("900 × 600 px · X 150 · Y 100")).toBeTruthy();
    fireEvent.keyDown(sel, { key: "Escape" }); expect([document.activeElement, router.back.mock.calls.length]).toEqual([btn("More"), 0]);
    fireEvent.keyDown(document.body, { key: "Escape" }); expect(router.back).toHaveBeenCalledOnce();
  });

  it("handles cancelled/line drags, stale/malformed responses, late saves, and unsupported/broken media", async () => {
    const invalidate = vi.spyOn(QueryClient.prototype, "invalidateQueries");
    detail();
    const img = openEditor(); draw(img);
    fireEvent.pointerDown(img, { clientX: 50, clientY: 75 }); fireEvent.pointerCancel(img);
    expect(editor().getByText("360 × 400 px · X 720 · Y 80")).toBeTruthy();
    fireEvent.pointerDown(img, { clientX: 50, clientY: 75 }); fireEvent.pointerUp(img, { clientX: 50, clientY: 95 });
    expect(btn("Save crop").disabled).toBe(true);
    fireEvent.click(btn("Cancel")); expect(screen.queryByRole("dialog")).toBeNull();

    post.mockResolvedValueOnce(Response.json({ error: "Source changed" }, { status: 409 })).mockResolvedValueOnce(Response.json({ item: source }, { status: 201 }));
    draw(openEditor());
    const save = btn("Save crop"); fireEvent.click(save); fireEvent.click(save);
    expect(post).toHaveBeenCalledOnce();
    expect((await screen.findByRole("alert")).textContent).toBe("Source changed");
    expect(save.disabled).toBe(false);
    invalidate.mockClear(); fireEvent.click(save);
    await screen.findByText(/Could not confirm/);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["items"] });
    expect(router.replace).not.toHaveBeenCalled();

    cleanup(); invalidate.mockClear();
    let resolve!: (v: Response) => void;
    post.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const show = detail(); draw(openEditor()); fireEvent.click(btn("Save crop"));
    show({ ...source, updatedAt: "newer" });
    await act(async () => resolve(success()));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["items"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["saves"] });
    expect(screen.getByRole("link", { name: "Open crop" }).getAttribute("href")).toBe("/w/art/i/crop%20%232");
    expect(router.replace).not.toHaveBeenCalled();

    for (const bad of [remote, { ...source, payload: { ...source.payload, media: { root: "store" as const, path: "raw.svg" } } }, { ...source, payload: { ...source.payload, media: { root: "store" as const, path: "photo.avif" } } }, FIXTURES.gif]) {
      show(bad);
      const more = screen.queryByTestId("item-more");
      if (more) fireEvent.click(more);
      expect(screen.queryByRole("button", { name: "Crop" })).toBeNull();
      if (more) fireEvent.click(more);
    }
    show(source); fireEvent.click(btn("More")); fireEvent.click(btn("Crop"));
    expect(btn("Save crop").disabled).toBe(true);
    fireEvent.error(editor().getByRole("img"));
    expect(editor().getByRole("alert").textContent).toMatch(/load the original/);
    expect(btn("Save crop").disabled).toBe(true);
  });
});
