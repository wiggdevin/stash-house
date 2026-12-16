import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { ItemDetail } from "@/library/ItemDetail";
import { hideToast, Toaster } from "@/library/Toast";

vi.mock("next/navigation", () => ({
  useRouter: () => ({}), usePathname: () => location.pathname, useSearchParams: () => new URLSearchParams(),
}));

function detail(item: StashItem) {
  window.history.replaceState(null, "", "/w/art/i/sample");
  vi.stubGlobal("fetch", async (url: string) => url.includes("/media/")
    ? new Response("image", { headers: { "Content-Type": "image/png" } })
    : Response.json({ boards: [], itemIds: [] }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Toaster />
      <ItemDetail item={{ ...item, boards: [] }} boards={[]} mode="page" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  hideToast();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

const download = () => screen.getByRole("link", { name: "Download" }) as HTMLAnchorElement;
const copy = () => screen.queryByRole("button", { name: "Copy image" });

it("names the original file from the title and drags its full workspace URL", () => {
  detail({ ...FIXTURES.image, title: "  Field: / Notes.jpg ", payload: {
    ...FIXTURES.image.payload, media: { root: "store", path: "art/full size.jpg" },
  } });
  const url = location.origin + "/w/art/media/store/art/full%20size.jpg";
  expect(download().download).toBe("Field Notes.jpg");
  expect(download().href).toBe(url);
  const setData = vi.fn();
  fireEvent.dragStart(screen.getByTestId("image-media"), { dataTransfer: { setData } });
  expect(setData).toHaveBeenCalledWith("DownloadURL", "image/jpeg:Field Notes.jpg:" + url);
  expect(setData).toHaveBeenCalledWith("text/uri-list", url);
});

it("exports the SVG render as PNG", () => {
  detail({ ...FIXTURES.image, title: "Mark.svg",
    payload: { ...FIXTURES.image.payload, media: { root: "library", path: "mark.svg" } },
    cover: { media: { root: "library", path: "mark.svg.png" }, width: 10, height: 10 },
  });
  expect(download().pathname).toBe("/w/art/media/library/mark.svg.png");
  expect(download().download).toBe("Mark.png");
  expect(copy()).toBeTruthy();
});

it("does not offer an external file", () => {
  detail({ ...FIXTURES.image, payload: {
    ...FIXTURES.image.payload, media: { root: "remote", url: "https://example.invalid/p.png" },
  } });
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
  expect(copy()).toBeNull();
});

it("downloads the video and never copies its poster", () => {
  detail(FIXTURES.video);
  expect(download().pathname).toBe("/w/art/media/store/fixtures/sample.mp4");
  expect(copy()).toBeNull();
});

it("keeps the animated GIF for download and offers copy", () => {
  detail(FIXTURES.gif);
  expect(download().download).toBe("Sample gif.gif");
  expect(copy()).toBeTruthy();
});

it("explains a refused clipboard write", async () => {
  detail(FIXTURES.image);
  vi.stubGlobal("ClipboardItem", class {});
  vi.stubGlobal("navigator", { clipboard: { write: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")) } });
  fireEvent.click(copy()!);
  expect((await screen.findByRole("alert")).textContent).toContain("Clipboard access denied");
});

it("blames the image, not the clipboard, when the file cannot be read", async () => {
  detail(FIXTURES.image);
  vi.stubGlobal("fetch", async () => new Response("gone", { status: 404 }));
  vi.stubGlobal("ClipboardItem", class { constructor(readonly parts: Record<string, Promise<Blob>>) {} });
  // Browsers reject the write with NotAllowedError when the promised blob rejects.
  vi.stubGlobal("navigator", { clipboard: { write: async ([item]: { parts: Record<string, Promise<Blob>> }[]) => {
    await item!.parts["image/png"]!.catch(() => {});
    throw new DOMException("Denied", "NotAllowedError");
  } } });
  fireEvent.click(copy()!);
  const text = (await screen.findByRole("alert")).textContent;
  expect(text).toContain("Couldn’t copy the image");
  expect(text).not.toContain("Clipboard access denied");
});

it("converts a JPEG to PNG and says Copied", async () => {
  detail({ ...FIXTURES.image, payload: { ...FIXTURES.image.payload, media: { root: "store", path: "art/photo.jpg" } } });
  vi.stubGlobal("fetch", async () => new Response("jpeg", { headers: { "Content-Type": "image/jpeg" } }));
  const close = vi.fn();
  vi.stubGlobal("createImageBitmap", async () => ({ width: 4, height: 3, close }));
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["png"], { type: "image/png" })));
  let written: Blob | undefined;
  vi.stubGlobal("ClipboardItem", class { constructor(readonly parts: Record<string, Promise<Blob>>) {} });
  vi.stubGlobal("navigator", { clipboard: { write: async ([item]: { parts: Record<string, Promise<Blob>> }[]) => {
    expect(Object.keys(item!.parts)).toEqual(["image/png"]);
    written = await item!.parts["image/png"];
  } } });
  fireEvent.click(copy()!);
  expect(await screen.findByText("Copied")).toBeTruthy();
  expect(written?.type).toBe("image/png");
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

it("cuts a long title without leaving a space before the extension", () => {
  detail({ ...FIXTURES.image, title: "a".repeat(59) + " tail\u202egnp" });
  expect(download().download).toMatch(/^a{59}\.[a-z0-9]+$/);
});
