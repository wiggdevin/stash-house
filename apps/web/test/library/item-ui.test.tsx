import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ItemSummary, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { infoPanel } from "@/library/stores";
import { makeBoard, makeSummary, qc, wrap } from "./_ui";

const place = vi.hoisted(() => vi.fn<(id: string, canvasId?: string) => Promise<string>>());
vi.mock("@/canvas", () => ({ placeOnCanvas: place }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }), usePathname: () => location.pathname, useSearchParams: () => new URLSearchParams() }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, replace: _r, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { InfoPanel } = await import("@/library/InfoPanel");
const { creditLine, ItemModal, sourceHost } = await import("@/library/ItemModal");
const { ItemDetail, MoreLikeThis } = await import("@/library/ItemDetail");
const { MadeFromSections } = await import("@/library/MadeFrom");
const { PlaceOnCanvasButton, placeItemOrThrow } = await import("@/library/PlaceOnCanvas");
const { shortCredit } = await import("@/library/credit");
const { ShareButton } = await import("@/library/ShareButton");
const { hideToast, showToast, Toaster, TOAST_BOTTOM_PX } = await import("@/library/Toast");

afterEach(() => {
  act(() => hideToast());
  cleanup();
  infoPanel.set(true);
  place.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("a made picture that is not saved yet", () => {
  it("offers one save at a time: the library first, then boards", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { calls.push(`${init?.method ?? "GET"} ${url}`); return Response.json({ boards: [], items: [], item: FIXTURES.image }); }));
    const item = { ...FIXTURES.image, id: "u_unsaved", provenance: { ...FIXTURES.image.provenance, generation: { ...FIXTURES.image.provenance.generation, draft: true } } } as StashItem;
    render(wrap(<ItemDetail item={item} boards={[]} mode="page" />));
    expect(screen.queryByTestId("save-button")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save to library" }));
    await screen.findByTestId("save-button");
    expect(screen.queryByTestId("draft-save")).toBeNull();
    expect(calls.some(c => c.startsWith("POST ") && c.endsWith("/items/u_unsaved/keep"))).toBe(true);
  });
});

describe("creditLine, ItemModal & InfoPanel credit", () => {
  it("formats source hosts, keeps licence clauses, hides sourceUrl placeholder, and keeps owner credits", () => {
    expect(creditLine("Credit the maker named in sourceUrl.", "https://savee.com/i/abc")).toBe("Credit the maker on savee.com.");
    expect(creditLine("Credit the maker named in sourceUrl.", "https://www.rebrand.gallery/x")).toBe("Credit the maker on rebrand.gallery.");
    expect(creditLine("Credit the maker named in the source.", "https://x.com/someone/status/1")).toBe("Credit the maker on x.com.");
    expect(creditLine("Credit the maker named in sourceUrl; keep the licence text with the files.", "https://fonts.google.com/specimen/Geist")).toBe("Credit the maker on fonts.google.com; keep the licence text with the files.");
    for (const url of [null, undefined, "", "not a url", "javascript:alert(1)", "file:///etc/passwd"]) {
      const line = creditLine("Credit the maker named in sourceUrl.", url);
      expect(line).toBe("Credit the maker named at the source.");
      expect(line).not.toMatch(/sourceUrl/);
    }
    expect(creditLine("Stash owner (generated).", "https://savee.com/i/abc")).toBe("Stash owner (generated).");
    expect(creditLine("Photo by Ana Ruiz, CC BY 4.0.", null)).toBe("Photo by Ana Ruiz, CC BY 4.0.");
    expect([sourceHost("http://www.cta.gallery/a"), sourceHost("ftp://x.org")]).toEqual(["cta.gallery", null]);
  });

  it("drops the linked source URL and a leftover title but keeps makers and licence terms", () => {
    const url = "https://www.example.com/work/1", short = (line: string, title = "Quiet kitchen") => shortCredit(line, url, title);
    expect(short(`Quiet kitchen (${url})`)).toBe("");
    expect(short(`Quiet kitchen by Studio Ana, found on Awwwards (${url})`)).toBe("Quiet kitchen by Studio Ana, found on Awwwards");
    expect(short(`Quiet kitchen (${url}), found on https://ana.example/list`)).toBe("Quiet kitchen, found on https://ana.example/list");
    expect(short(`Ana Ruiz (${url}). CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).`)).toBe("Ana Ruiz. CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).");
    expect(short("Ana Ruiz", "Ana Ruiz")).toBe("Ana Ruiz");
    expect(shortCredit(`Quiet kitchen (${url})`, null, "Quiet kitchen")).toBe(`Quiet kitchen (${url})`);
  });

  it("renders real host in ItemModal and InfoPanel and avoids raw id in modal aria-label", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ boards: [] })));
    const item = { ...FIXTURES.image, title: "", provenance: { ...FIXTURES.image.provenance, sourceUrl: "https://savee.com/i/abc" }, rights: { ...FIXTURES.image.rights, attribution: "Credit the maker named in sourceUrl." } };
    render(wrap(<ItemModal item={item} boards={[]} />));
    const modal = screen.getByTestId("item-modal");
    expect(modal.textContent).toContain("Credit the maker on savee.com.");
    expect(modal.textContent).not.toContain("sourceUrl");
    expect(modal.getAttribute("aria-label")).toBe("Save details: Untitled item");
    cleanup();
    const { container } = render(wrap(<InfoPanel item={{ ...item, provenance: { ...item.provenance, sourceUrl: "https://upload.wikimedia.org/x.jpg" } }} boards={[]} />));
    expect(container.textContent).toContain("Credit the maker on upload.wikimedia.org.");
    expect(container.textContent).not.toContain("sourceUrl");
  });
});

describe("MadeFromSections & MoreLikeThis", () => {
  it("lists madeFrom sources with roles and same-origin files only; hides for library items", async () => {
    const src = FIXTURES.image;
    vi.stubGlobal("fetch", async (url: string) => (url.includes(src.id) ? Response.json({ item: src }) : new Response("{}", { status: 404 })));
    const item = {
      ...FIXTURES["design-kit"],
      links: [{ label: "DESIGN.md", url: "/media/store/makes/m_x/DESIGN.md" }, { label: "Elsewhere", url: "https://example.com" }, { label: "Sneaky", url: "//evil.example/x" }, { label: "Sneaky2", url: "/\\evil.example/x" }],
      provenance: { ...FIXTURES["design-kit"].provenance, madeFrom: [{ itemId: src.id, part: null, role: "background" as const }, { itemId: "gone-1", part: null, role: "font" as const }] },
    };
    render(wrap(<MadeFromSections item={item} />));
    const rows = screen.getAllByTestId("info-made-from");
    expect(rows.map((r) => r.getAttribute("href"))).toEqual([`/i/${src.id}`, "/i/gone-1"]);
    await waitFor(() => expect(rows[0]!.textContent).toBe(`${src.title}Background`));
    expect(rows[1]!.textContent).toBe("gone-1Font");
    expect(screen.getAllByTestId("info-file").map((a) => a.textContent)).toEqual(["DESIGN.md"]);
    cleanup();
    expect(render(wrap(<MadeFromSections item={FIXTURES.image} />)).container.innerHTML).toBe("");
  });

  it("renders MoreLikeThis grid on non-empty answer in one request and hides when empty", async () => {
    window.matchMedia ??= ((q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia;
    globalThis.IntersectionObserver ??= class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } } as unknown as typeof IntersectionObserver;
    let answer: ItemSummary[] = [makeSummary("a", { tags: ["glass"] }), makeSummary("b", { tags: ["glass"] })];
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return Response.json({ items: answer, pageInfo: { nextCursor: null, total: answer.length }, reasons: Object.fromEntries(answer.map((s) => [s.id, ["tags: glass"]])) });
    });
    render(wrap(<MoreLikeThis itemId="seed" />, qc(60_000)));
    const section = await screen.findByTestId("more-like-this");
    expect(within(section).getByRole("heading", { name: "More like this" })).toBeTruthy();
    await waitFor(() => expect(within(section).getAllByTestId("grid-tile").map((t) => t.dataset.itemId)).toEqual(["a", "b"]));
    expect(within(section).queryByTestId("grid-count")).toBeNull();
    expect(requests.filter((r) => r.startsWith("/api/items"))).toEqual(["/api/items?similarTo=seed&limit=30&work=hide"]);

    cleanup(); answer = [];
    const client = qc(60_000);
    const view = render(wrap(<MoreLikeThis itemId="seed" />, client));
    await waitFor(() => {
      const done = client.getQueryCache().findAll().filter((q) => JSON.stringify(q.queryKey).includes('"similarTo":"seed"'));
      expect(done.map((q) => [q.state.status, q.state.fetchStatus])).toEqual([["success", "idle"]]);
    });
    expect(view.container.innerHTML).toBe("");
  });
});

describe("Toaster & PlaceOnCanvas", () => {
  it("positions toast above the resting dock", () => {
    render(<Toaster />);
    act(() => showToast({ message: "Placed on canvas “main”", link: { href: "/canvas/main", label: "Open canvas" } }));
    const layer = screen.getByTestId("toast-layer");
    expect([TOAST_BOTTOM_PX, layer.style.top, layer.style.bottom]).toEqual([92, "", "92px"]);
    expect(layer.className).not.toMatch(/\bbottom-/);
    expect(layer.className).toMatch(/justify-center/);
    expect(screen.getByTestId("toast").textContent).toContain("Placed on canvas");
  });

  it("wraps long errors and keeps focus on the canvas button while placing", async () => {
    let done!: (url: string) => void;
    place.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    render(<><PlaceOnCanvasButton itemId="a" /><Toaster /></>);
    const button = screen.getByTestId("place-on-canvas") as HTMLButtonElement;
    button.focus(); fireEvent.click(button);
    expect([button.disabled, button.getAttribute("aria-busy")]).toEqual([false, "true"]);
    fireEvent.click(button);
    await waitFor(() => expect(place).toHaveBeenCalledOnce());
    await act(async () => done("/canvas/main"));
    expect(document.activeElement).toBe(button);
    act(() => showToast({ message: "A long error", tone: "error" }));
    expect(screen.getByText("A long error").className).toContain("wrap-anywhere");
  });

  it("names a failed share copy", async () => {
    vi.stubGlobal("navigator", {});
    render(<ShareButton />);
    fireEvent.click(screen.getByRole("button", { name: "Share: copy link" }));
    expect((await screen.findByRole("button", { name: "Copy failed" })).dataset.state).toBe("failed");
  });

  it("places via button and placeItemOrThrow, showing canvas link or error toast", async () => {
    place.mockResolvedValueOnce("/canvas/main").mockRejectedValueOnce(new Error("placeOnCanvas: the sync server at ws://x did not answer"))
      .mockResolvedValueOnce("/c/main").mockRejectedValueOnce(new Error("placeOnCanvas: the canvas server is offline"));
    render(<><PlaceOnCanvasButton itemId="fonts-geist" /><Toaster /></>);
    await act(async () => { fireEvent.click(screen.getByTestId("place-on-canvas")); });
    expect(place).toHaveBeenCalledWith("fonts-geist");
    expect((await screen.findByTestId("toast")).textContent).toContain("main");
    expect(screen.getByTestId("toast-link").getAttribute("href")).toBe("/canvas/main");
    expect((screen.getByTestId("place-on-canvas") as HTMLButtonElement).disabled).toBe(false);

    cleanup();
    render(<><PlaceOnCanvasButton itemId="fonts-geist" compact /><Toaster /></>);
    await act(async () => { fireEvent.click(screen.getByTestId("place-on-canvas")); });
    const errToast = await screen.findByTestId("toast");
    expect([errToast.getAttribute("data-tone"), screen.queryByTestId("toast-link")]).toEqual(["error", null]);
    expect(errToast.textContent).toContain("did not answer");

    await expect(placeItemOrThrow("u_1")).resolves.toBeUndefined();
    expect((await screen.findByTestId("toast")).textContent).toContain("Placed on canvas “main”");
    await expect(placeItemOrThrow("u_1")).rejects.toThrow("it was not placed");
    expect((await screen.findByTestId("toast")).textContent).toContain("Could not place on canvas: the canvas server is offline");
  });
});

describe("ItemDetail actions, media download, drag & clipboard copy", () => {
  const show = (item: StashItem, agent = true, generation = true) => {
    window.history.replaceState(null, "", "/w/art/i/sample");
    vi.stubGlobal("fetch", async (url: string) => url.includes("/media/") ? new Response("image", { headers: { "Content-Type": "image/png" } }) : Response.json({ boards: [], itemIds: [] }));
    render(wrap(<AgentCapabilityProvider capabilities={{ agent, generation, authorityKey: null }}>
      <Toaster /><ItemDetail item={{ ...item, boards: [] }} boards={[]} mode="page" />
    </AgentCapabilityProvider>));
  };
  const openMenu = () => {
    fireEvent.click(screen.getByTestId("item-more"));
    return screen.getByRole("dialog", { name: "Item actions" });
  };
  const headerButtons = () => within(screen.getByTestId("item-back").closest("header")!).getAllByRole("button").map(b => b.dataset.testid);

  it.each([
    [FIXTURES.image, true, true, ["Remix", "Crop", "Copy image", "Download"]],
    [FIXTURES.image, true, false, ["Crop", "Copy image", "Download"]],
    [FIXTURES.video, true, true, ["Remix", "Recreate motion", "Download"]],
    [FIXTURES.video, false, false, ["Download"]],
    [{ ...FIXTURES.video, payload: { ...FIXTURES.video.payload, poster: null } }, true, true, ["Recreate motion", "Download"]],
    [FIXTURES.gif, false, false, ["Copy image", "Download"]],
    [FIXTURES.link, true, true, []],
    [{ ...FIXTURES.image, payload: { ...FIXTURES.image.payload, media: { root: "remote", url: "https://example.invalid/p.png" } } }, false, true, []],
  ] satisfies [StashItem, boolean, boolean, string[]][])("shows applicable actions for %s with chat %s and generation %s", (item, agent, generation, actions) => {
    show(item, agent, generation);
    expect(headerButtons()).toEqual(["item-back", "item-prev", "item-next", ...(agent ? ["item-ask"] : []),
      `favorite-${item.id}`, "place-on-canvas", ...(actions.length ? ["item-more"] : []), "save-button", "item-info-toggle"]);
    expect(screen.getByTestId("item-page").querySelector("header [title]")).toBeNull();
    for (const [id, key] of Object.entries({ "item-prev": "ArrowLeft", "item-next": "ArrowRight", "save-button": "S", "item-info-toggle": "I" })) {
      expect(screen.getByTestId(id).getAttribute("aria-keyshortcuts")).toBe(key);
    }
    if (!actions.length) return;
    const menu = openMenu();
    const rows = [...menu.querySelectorAll("button, a")];
    expect(rows.map(row => row.textContent)).toEqual(actions);
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0]!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(rows.at(-1));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByTestId("item-more"));
  });

  it("focuses the menu itself after a pointer opens it and reaches rows with arrows", () => {
    show(FIXTURES.image);
    fireEvent.click(screen.getByTestId("item-more"), { detail: 1 });
    const menu = screen.getByRole("dialog", { name: "Item actions" }), rows = within(menu).getAllByRole("button");
    expect(document.activeElement).toBe(menu.firstElementChild);
    for (const [key, row] of [["ArrowDown", rows[0]], ["ArrowDown", rows[1]], ["ArrowUp", rows[0]], ["ArrowUp", screen.getByTestId("item-download")], ["ArrowDown", rows[0]]] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(document.activeElement).toBe(row);
    }
  });

  it("moves Ask and Canvas into More on phones and preserves the desktop Info setting", () => {
    let phone = true;
    const changes = new EventTarget();
    vi.stubGlobal("matchMedia", (query: string) => query.includes("640px")
      ? Object.assign(changes, { matches: phone }) : Object.assign(new EventTarget(), { matches: false }));
    infoPanel.set(false);
    show(FIXTURES.image);
    expect(headerButtons()).toEqual(["item-back", "favorite-fx-image", "item-more", "save-button"]);
    expect(screen.getByTestId("info-panel")).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "i" });
    expect(infoPanel.get()).toBe(false);
    const menu = openMenu();
    expect(within(menu).getAllByRole("button").map(b => b.textContent)).toEqual(["Ask", "Place on canvas", "Remix", "Crop", "Copy image"]);
    fireEvent.keyDown(menu, { key: "Escape" });
    phone = false;
    act(() => { changes.dispatchEvent(new Event("change")); });
    expect(screen.queryByTestId("info-panel")).toBeNull();
    expect(headerButtons()).toContain("item-ask");
    expect(headerButtons()).toContain("place-on-canvas");
  });

  it("opens Remix outside the closed menu and returns focus to More without closing the modal", () => {
    vi.stubGlobal("fetch", async () => Response.json({ boards: [], itemIds: [] }));
    render(wrap(<ItemModal item={FIXTURES.image} boards={[]} />));
    const menu = openMenu();
    fireEvent.click(within(menu).getByTestId("remix-button"));
    const input = screen.getByTestId("remix-prompt-input");
    expect(menu.hidden).toBe(true);
    expect(menu.contains(input)).toBe(false);
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(screen.getByTestId("remix-cancel"));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByTestId("remix-prompt")).toBeNull();
    expect(document.activeElement).toBe(within(screen.getByTestId("item-modal")).getByTestId("item-more"));
  });
  const download = () => screen.getByRole("link", { name: "Download" }) as HTMLAnchorElement;
  const copy = () => screen.queryByRole("button", { name: "Copy image" });

  it("names downloads, sets drag URLs, exports SVG as PNG, handles GIF/video/remote and long titles", () => {
    show({ ...FIXTURES.image, title: "  Field: / Notes.jpg ", payload: { ...FIXTURES.image.payload, media: { root: "store", path: "art/full size.jpg" } } });
    openMenu();
    const url = location.origin + "/w/art/media/store/art/full%20size.jpg";
    expect([download().download, download().href]).toEqual(["Field Notes.jpg", url]);
    const setData = vi.fn();
    fireEvent.dragStart(screen.getByTestId("image-media"), { dataTransfer: { setData } });
    expect(setData).toHaveBeenCalledWith("DownloadURL", "image/jpeg:Field Notes.jpg:" + url);
    expect(setData).toHaveBeenCalledWith("text/uri-list", url);

    cleanup();
    show({ ...FIXTURES.image, title: "Mark.svg", payload: { ...FIXTURES.image.payload, media: { root: "library", path: "mark.svg" } }, cover: { media: { root: "library", path: "mark.svg.png" }, width: 10, height: 10 } });
    openMenu();
    expect([download().pathname, download().download, !!copy()]).toEqual(["/w/art/media/library/mark.svg.png", "Mark.png", true]);

    cleanup();
    show({ ...FIXTURES.image, payload: { ...FIXTURES.image.payload, media: { root: "remote", url: "https://example.invalid/p.png" } } });
    openMenu();
    expect([screen.queryByRole("link", { name: "Download" }), copy()]).toEqual([null, null]);

    cleanup(); show(FIXTURES.video);
    openMenu();
    expect([download().pathname, copy()]).toEqual(["/w/art/media/store/fixtures/sample.mp4", null]);

    cleanup(); show(FIXTURES.gif);
    openMenu();
    expect([download().download, !!copy()]).toEqual(["Sample gif.gif", true]);

    cleanup(); show({ ...FIXTURES.image, title: "a".repeat(59) + " tail\u202egnp" });
    openMenu();
    expect(download().download).toMatch(/^a{59}\.[a-z0-9]+$/);
  });

  it("handles denied clipboard, unreadable image fetch, and JPEG-to-PNG clipboard conversion", async () => {
    show(FIXTURES.image);
    vi.stubGlobal("ClipboardItem", class {});
    vi.stubGlobal("navigator", { clipboard: { write: vi.fn().mockRejectedValue(new DOMException("Denied", "NotAllowedError")) } });
    openMenu(); fireEvent.click(copy()!);
    expect((await screen.findByRole("alert")).textContent).toContain("Clipboard access denied");

    cleanup(); show(FIXTURES.image);
    vi.stubGlobal("fetch", async () => new Response("gone", { status: 404 }));
    vi.stubGlobal("ClipboardItem", class { constructor(readonly parts: Record<string, Promise<Blob>>) {} });
    vi.stubGlobal("navigator", { clipboard: { write: async ([item]: { parts: Record<string, Promise<Blob>> }[]) => { await item!.parts["image/png"]!.catch(() => {}); throw new DOMException("Denied", "NotAllowedError"); } } });
    openMenu(); fireEvent.click(copy()!);
    const errText = (await screen.findByRole("alert")).textContent;
    expect(errText).toContain("Couldn’t copy the image");
    expect(errText).not.toContain("Clipboard access denied");

    cleanup();
    show({ ...FIXTURES.image, payload: { ...FIXTURES.image.payload, media: { root: "store", path: "art/photo.jpg" } } });
    vi.stubGlobal("fetch", async () => new Response("jpeg", { headers: { "Content-Type": "image/jpeg" } }));
    const close = vi.fn(), drawImage = vi.fn();
    vi.stubGlobal("createImageBitmap", async () => ({ width: 4, height: 3, close }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["png"], { type: "image/png" })));
    let written: Blob | undefined;
    vi.stubGlobal("navigator", { clipboard: { write: async ([item]: { parts: Record<string, Promise<Blob>> }[]) => { expect(Object.keys(item!.parts)).toEqual(["image/png"]); written = await item!.parts["image/png"]; } } });
    openMenu(); fireEvent.click(copy()!);
    expect(await screen.findByText("Copied")).toBeTruthy();
    expect([written?.type, drawImage.mock.calls.length, close.mock.calls.length]).toEqual(["image/png", 1, 1]);
  });
});

it("pauses action toasts during hover and keyboard focus, allowing ten seconds of reading time", () => {
  vi.useFakeTimers();
  try {
    render(<Toaster />);
    act(() => showToast({ message: "Removed", action: { label: "Undo", run: vi.fn() }, durationMs: 500 }));
    const toast = screen.getByTestId("toast");
    act(() => vi.advanceTimersByTime(9000));
    expect(toast.isConnected).toBe(true);
    fireEvent.mouseEnter(toast);
    act(() => vi.advanceTimersByTime(11000));
    fireEvent.focus(screen.getByText("Undo"));
    fireEvent.mouseLeave(toast);
    act(() => vi.advanceTimersByTime(11000));
    expect(toast.isConnected).toBe(true);
    fireEvent.blur(screen.getByText("Undo"));
    act(() => vi.advanceTimersByTime(1001));
    expect(toast.isConnected).toBe(false);
  } finally { vi.useRealTimers(); }
});

describe("item details", () => {
  it("links valid colours and tags, expands after six and hides empty boards", () => {
    vi.stubGlobal("fetch", async () => Response.json({}));
    const tags = ["one", "two", "three", "four", "five", "six", "a & b", "eight"];
    render(wrap(<InfoPanel item={{ ...FIXTURES.image, tags, colors: ["#AAbbCC", "invalid", "#ab", "123456"] }} boards={[]} />));
    const colours = within(screen.getByRole("list", { name: "Colours" })).getAllByRole("link");
    expect(colours.map(a => [a.getAttribute("aria-label"), a.getAttribute("href")])).toEqual([
      ["#aabbcc", "/search?nearColor=aabbcc"], ["#123456", "/search?nearColor=123456"],
    ]);
    expect(screen.getAllByTestId("info-tag").map(t => t.textContent)).toEqual(tags.slice(0, 6));
    fireEvent.click(screen.getByRole("button", { name: "+2" }));
    expect(screen.getAllByTestId("info-tag").map(t => t.textContent)).toEqual(tags);
    expect(screen.getByRole("link", { name: "a & b" }).getAttribute("href")).toBe("/search?q=a%20%26%20b");
    expect(screen.queryByRole("heading", { name: /boards/i })).toBeNull();
    expect(screen.getByText("Reference only")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
  });

  it("keeps full credit last and only offers More when the clamped text overflows", () => {
    vi.stubGlobal("fetch", async () => Response.json({}));
    const attribution = "Photo by A. Maker  https://example.invalid/" + "a".repeat(500) + "\nLicence terms apply.";
    const item = { ...FIXTURES.image, summary: "A long summary. ".repeat(30), rights: { ...FIXTURES.image.rights, commercialUse: true, attribution } };
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "P" ? 200 : 0;
    });
    render(wrap(<InfoPanel item={item} boards={[{ ...makeBoard("b1", "Posters", { itemCount: 12 }), coverUrl: null }]} />));
    expect(screen.getByText("Commercial use OK")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Boards" })).toBeTruthy();
    expect(screen.getByTestId("info-board").textContent).toBe("Posters12");
    const [summary, credit] = screen.getByTestId("info-panel").querySelectorAll("p");
    expect(summary?.classList.contains("line-clamp-4")).toBe(true);
    expect(credit?.classList.contains("line-clamp-2")).toBe(true);
    expect(credit?.classList.contains("wrap-anywhere")).toBe(true);
    expect(credit?.textContent).toBe(attribution);
    expect(credit?.parentElement?.nextElementSibling).toBeNull();
    const controls = screen.getAllByRole("button", { name: "More" });
    expect(controls).toHaveLength(2);
    fireEvent.click(controls[1]!);
    expect(credit?.classList.contains("line-clamp-2")).toBe(false);
    expect(credit?.textContent).toBe(attribution);
    expect(summary?.classList.contains("line-clamp-4")).toBe(true);
    fireEvent.click(controls[0]!);
    expect(summary?.classList.contains("line-clamp-4")).toBe(false);
  });
});
