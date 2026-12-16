/**
 * Maker-B pill row UI: links and aria-current, hidden pills, facet counts, the create / rename / move / hide /
 * delete menu, and recent searches under the nav field. The API is a small in-memory fake behind fetch.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FacetsResponse, Pill } from "@stash/schema";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }));
const search = vi.hoisted(() => ({ params: "" }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/", useSearchParams: () => new URLSearchParams(search.params) }));
vi.mock("next/link", () => ({
  default: ({ href, children, scroll: _s, prefetch: _p, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; scroll?: boolean; prefetch?: boolean }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { PillRow, pillHref } = await import("@/library/pills/PillRow");
const { pillCount, visiblePills } = await import("@/library/pills/use-pills");
const { Nav } = await import("@/library/Nav");

const pill = (slug: string, position: string, extra: Partial<Pill> = {}): Pill => ({
  id: `pill_${slug}`,
  slug,
  label: slug === "all" ? "All" : slug[0]!.toUpperCase() + slug.slice(1),
  source: "builtin",
  filter: slug === "all" ? {} : { kinds: [slug as "image"] },
  hidden: false,
  position,
  ...extra,
});
const FACETS: FacetsResponse = {
  total: 12345,
  kinds: [
    { kind: "image", count: 900 },
    { kind: "video", count: 12 },
  ],
  types: [],
  sources: [],
  colors: [],
  boards: [],
  made: 0,
  favorites: 0,
};

let pills: Pill[];
let searches: { q: string; at: string }[];
let calls: { method: string; url: string; body: unknown }[];

beforeEach(() => {
  pills = [pill("all", "a0"), pill("image", "a1"), pill("video", "a2", { hidden: true }), pill("mood", "a3", { source: "saved", filter: { q: "mood" }, label: "Mood" })];
  searches = [
    { q: "serif posters", at: "2026-12-07T00:00:00Z" },
    { q: "grain", at: "2026-12-06T00:00:00Z" },
  ];
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });
      const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
      if (url.startsWith("/api/facets")) return ok(FACETS);
      if (url === "/api/pills" && method === "GET") return ok({ pills });
      if (url === "/api/pills" && method === "POST") {
        const b = body as { label: string; filter: Pill["filter"] };
        const p = pill("grain-studies", "a9", { label: b.label, filter: b.filter, source: "saved" });
        pills = [...pills, p];
        return ok({ pill: p }, 201);
      }
      if (url.startsWith("/api/pills/")) {
        const id = decodeURIComponent(url.slice("/api/pills/".length));
        if (method === "DELETE") return ((pills = pills.filter((p) => p.id !== id)), ok({ deleted: id }));
        pills = pills.map((p) => (p.id === id ? { ...p, ...(body as Partial<Pill>) } : p));
        return ok({ pill: pills.find((p) => p.id === id) });
      }
      if (url.startsWith("/api/searches/recent")) {
        if (method === "POST") searches = [{ q: (body as { q: string }).q, at: "2026-12-07T01:00:00Z" }, ...searches];
        if (method === "DELETE") searches = url.includes("?q=") ? searches.filter((s) => s.q !== decodeURIComponent(url.split("?q=")[1]!)) : [];
        return ok({ searches });
      }
      return ok({ error: "not found" }, 404);
    }),
  );
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  router.push.mockReset();
  router.replace.mockReset();
  search.params = "";
});

function wrap(node: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })) {
  return <QueryClientProvider client={client}>{node}</QueryClientProvider>;
}

describe("pill helpers", () => {
  it("links all to / and others to ?tab=", () => {
    expect(pillHref("all")).toBe("/");
    expect(pillHref("image")).toBe("/?tab=image");
  });
  it("hides hidden pills unless active, and sorts by position", () => {
    const list = [pill("b", "a2"), pill("a", "a1"), pill("h", "a3", { hidden: true })];
    expect(visiblePills(list, "all").map((p) => p.slug)).toEqual(["a", "b"]);
    expect(visiblePills(list, "h").map((p) => p.slug)).toEqual(["a", "b", "h"]);
  });
  it("counts All and single-kind built-ins only", () => {
    expect(pillCount(pill("all", "a0"), FACETS)).toBe(12345);
    expect(pillCount(pill("image", "a1"), FACETS)).toBe(900);
    expect(pillCount(pill("gif", "a1"), FACETS)).toBe(0);
    expect(pillCount(pill("mood", "a1", { source: "saved", filter: { q: "x" } }), FACETS)).toBeNull();
    expect(pillCount(pill("all", "a0"), undefined)).toBeNull();
  });
});

describe("PillRow", () => {
  it("renders links, marks the active pill, leaves hidden pills out and shows counts", async () => {
    const horizontal = vi.spyOn(Element.prototype, "scrollLeft", "set");
    render(wrap(<PillRow active="image" initial={pills} />));
    expect(screen.getByTestId("pill-all").getAttribute("href")).toBe("/");
    const image = screen.getByTestId("pill-image");
    expect(image.getAttribute("href")).toBe("/?tab=image");
    expect(image.getAttribute("aria-current")).toBe("page");
    expect(screen.getByTestId("pill-all").getAttribute("aria-current")).toBeNull();
    expect(screen.queryByTestId("pill-video")).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("12345 items")).toBeTruthy());
    expect(screen.getByLabelText("12345 items").textContent).toBe("12.3K");
    await waitFor(() => expect(horizontal).toHaveBeenCalled());
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it("leaves empty built-in kinds out of the row once counts load, unless active", async () => {
    pills = [...pills, pill("gif", "a4")];
    render(wrap(<PillRow active="all" initial={pills} />));
    expect(screen.getByTestId("pill-gif")).toBeTruthy(); // no counts yet: shown
    await waitFor(() => expect(screen.queryByTestId("pill-gif")).toBeNull());
    cleanup();
    render(wrap(<PillRow active="gif" initial={pills} />));
    await waitFor(() => expect(screen.getByLabelText("12345 items")).toBeTruthy());
    expect(screen.getByTestId("pill-gif")).toBeTruthy();
  });

  it("shows only positive type counts alongside the saved pills", async () => {
    FACETS.types = [{ type: "logo", count: 3 }, { type: "photo", count: 0 }];
    try {
      render(wrap(<PillRow active="all" initial={pills} query={{}} />));
      const logo = await screen.findByTestId("type-logo");
      expect(logo.textContent).toBe("Logos3");
      expect(within(logo).getByLabelText("3 items")).toBeTruthy();
      expect(screen.queryByTestId("type-photo")).toBeNull();
      expect(screen.getByTestId("pill-mood")).toBeTruthy();
    } finally { FACETS.types = []; }
  });

  it("keeps a selected type visible at zero and can deselect it", async () => {
    render(wrap(<PillRow active="all" initial={pills} query={{ type: "ui" }} />));
    const chip = await screen.findByTestId("type-ui");
    expect(chip.getAttribute("aria-current")).toBe("page");
    expect(chip.getAttribute("href")).toBe("/");
    expect(screen.getByTestId("pill-all").getAttribute("aria-current")).toBeNull();
    await waitFor(() => expect(within(chip).getByLabelText("0 items")).toBeTruthy());
  });

  it("scrolls the selected type horizontally once after late initial kind counts remove earlier pills", async () => {
    const horizontal = vi.spyOn(Element.prototype, "scrollLeft", "set");
    const vertical = vi.spyOn(Element.prototype, "scrollTop", "set");
    pills = [...pills, pill("gif", "a4")];
    FACETS.types = [{ type: "logo", count: 2 }];
    const fetchNow = globalThis.fetch;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/facets") await pending;
      return fetchNow(url, init);
    }));
    try {
      render(wrap(<PillRow active="all" initial={pills} query={{ type: "logo" }} />));
      const chip = await screen.findByTestId("type-logo");
      await waitFor(() => expect(within(chip).getByLabelText("2 items")).toBeTruthy());
      expect(screen.getByTestId("pill-gif")).toBeTruthy();
      expect(horizontal).not.toHaveBeenCalled();
      release();
      await waitFor(() => expect(screen.queryByTestId("pill-gif")).toBeNull());
      await waitFor(() => expect(horizontal).toHaveBeenCalledTimes(1));
      expect(horizontal.mock.contexts).toEqual([screen.getByRole("navigation", { name: "Library filters" })]);
      expect(vertical).not.toHaveBeenCalled();
      expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    } finally { release(); FACETS.types = []; }
  });

  it("type links keep the other filters and reset paging; saved pill links leave the type", async () => {
    FACETS.types = [{ type: "motion", count: 2 }];
    try {
      render(wrap(<PillRow active="mood" initial={pills} query={{ tab: "mood", type: "logo", q: "screen", kind: "video", board: "made", favorite: "1", limit: 60 }} />));
      const chip = await screen.findByTestId("type-motion");
      const params = new URL(chip.getAttribute("href")!, "http://localhost").searchParams;
      expect(Object.fromEntries(params)).toEqual({ tab: "mood", type: "motion", q: "screen", kind: "video", board: "made", favorite: "1" });
      expect(calls.some(c => c.url.startsWith("/api/facets?") && new URL(c.url, "http://localhost").searchParams.get("tab") === "mood")).toBe(true);
      expect(screen.getByTestId("pill-image").getAttribute("href")).toBe("/?tab=image");
      expect(screen.getByTestId("pill-mood").getAttribute("href")).toBe("/?tab=mood");
      expect(screen.getByTestId("pill-all").getAttribute("href")).toBe("/");
      expect(screen.getByTestId("pill-mood").getAttribute("aria-current")).toBe("page");
    } finally { FACETS.types = []; }
  });

  it("never scrolls vertically or scrolls again on a same-selection facet refetch; scrolls on selection change", async () => {
    const horizontal = vi.spyOn(Element.prototype, "scrollLeft", "set");
    const vertical = vi.spyOn(Element.prototype, "scrollTop", "set");
    const windowScroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    FACETS.types = [{ type: "logo", count: 2 }, { type: "photo", count: 1 }];
    try {
      const { rerender } = render(wrap(<PillRow active="all" initial={pills} query={{ type: "logo" }} />, client));
      await waitFor(() => expect(within(screen.getByTestId("type-logo")).getByLabelText("2 items")).toBeTruthy());
      await waitFor(() => expect(horizontal).toHaveBeenCalledTimes(1));
      horizontal.mockClear();
      FACETS.types = [{ type: "logo", count: 3 }, { type: "photo", count: 1 }];
      await act(async () => { await client.invalidateQueries({ queryKey: ["facets"] }); });
      await waitFor(() => expect(within(screen.getByTestId("type-logo")).getByLabelText("3 items")).toBeTruthy());
      expect(horizontal).not.toHaveBeenCalled();
      rerender(wrap(<PillRow active="all" initial={pills} query={{ type: "photo" }} />, client));
      await waitFor(() => expect(within(screen.getByTestId("type-photo")).getByLabelText("1 items")).toBeTruthy());
      await waitFor(() => expect(horizontal).toHaveBeenCalledTimes(1));
      expect(vertical).not.toHaveBeenCalled();
      expect(windowScroll).not.toHaveBeenCalled();
      expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    } finally { FACETS.types = []; }
  });

  it("creates a saved filter and opens its tab", async () => {
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit filters" }));
    fireEvent.click(screen.getByTestId("pill-new"));
    const save = screen.getByTestId("pill-new-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Filter name"), { target: { value: "Grain studies" } });
    expect(save.disabled).toBe(true); // a name alone is not a filter
    fireEvent.click(screen.getByTestId("pill-new-kind-image"));
    expect(screen.getByTestId("pill-new-kind-image").getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByLabelText("Search words (optional)"), { target: { value: " grain " } });
    fireEvent.click(save);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/?tab=grain-studies", { scroll: false }));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ label: "Grain studies", filter: { kinds: ["image"], q: "grain" } });
    await waitFor(() => expect(screen.getByTestId("pill-grain-studies")).toBeTruthy());
  });

  it("moves, hides, renames and deletes from the menu; All cannot hide and built-ins cannot delete", async () => {
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-image"));
    const menu = screen.getByTestId("pill-menu");
    expect((within(menu).getByTestId("pill-hide-all") as HTMLButtonElement).disabled).toBe(true);
    expect((within(menu).getByTestId("pill-left-all") as HTMLButtonElement).disabled).toBe(true);
    expect(within(menu).queryByTestId("pill-delete-image")).toBeNull();
    fireEvent.click(within(menu).getByRole("button", { name: "Move Image right" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ url: "/api/pills/pill_image", body: { before: "pill_video" } });

    fireEvent.click(within(menu).getByRole("button", { name: "Show Video" }));
    await waitFor(() => expect(screen.getByTestId("pill-video")).toBeTruthy());

    fireEvent.click(within(menu).getByRole("button", { name: "Rename Mood" }));
    fireEvent.change(screen.getByLabelText("New name for Mood"), { target: { value: "Moods" } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(screen.getByTestId("pill-mood").textContent).toBe("Moods"));

    fireEvent.click(within(menu).getByRole("button", { name: "Delete Moods" }));
    await waitFor(() => expect(screen.queryByTestId("pill-mood")).toBeNull());
    expect(router.replace).not.toHaveBeenCalled(); // not the open tab: the page stays where it is
  });

  it("deleting the open saved filter goes back to All, so the grid never pages a deleted tab", async () => {
    search.params = "tab=mood";
    render(wrap(<PillRow active="mood" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-mood"));
    fireEvent.click(within(screen.getByTestId("pill-menu")).getByRole("button", { name: "Delete Mood" }));
    await waitFor(() => expect(calls.some((c) => c.method === "DELETE" && c.url === "/api/pills/pill_mood")).toBe(true));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/", { scroll: false }));
  });
});

describe("pill menu (audit 2026-12-15)", () => {
  it("Escape in the rename field cancels the rename and keeps the menu open (neon-library-kinds-r1-5)", () => {
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-image"));
    fireEvent.click(within(screen.getByTestId("pill-menu")).getByRole("button", { name: "Rename Mood" }));
    fireEvent.keyDown(screen.getByLabelText("New name for Mood"), { key: "Escape" });
    expect(screen.queryByTestId("pill-menu")).not.toBeNull();
    expect(screen.queryByLabelText("New name for Mood")).toBeNull();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByTestId("pill-menu")).toBeNull();
  });

  it("shows the error of a failed hide, move or delete (opus-library-kinds-r1-1)", async () => {
    const base = globalThis.fetch;
    const fail = (error: string) => new Response(JSON.stringify({ error }), { status: 409, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) =>
      init?.method === "PATCH" ? fail("the neighbour pill is gone")
        : init?.method === "DELETE" ? fail("that saved filter was already removed")
        : base(url, init)));
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-image"));
    const menu = screen.getByTestId("pill-menu");
    fireEvent.click(within(menu).getByRole("button", { name: "Hide Image" }));
    await waitFor(() => expect(within(menu).getByRole("alert").textContent).toMatch(/neighbour pill is gone/));
    fireEvent.click(within(menu).getByRole("button", { name: "Delete Mood" }));
    await waitFor(() => expect(within(menu).getByRole("alert").textContent).toMatch(/already removed/));
    expect(within(menu).getAllByRole("alert")).toHaveLength(1);
  });
});

describe("recent searches in the nav", () => {
  it("shows on focus, filters as you type, runs a picked search and records submitted ones", async () => {
    render(wrap(<Nav />));
    const field = screen.getByTestId("nav-search");
    fireEvent.focus(field);
    await waitFor(() => expect(screen.getByTestId("recent-searches")).toBeTruthy());
    fireEvent.change(field, { target: { value: "ser" } });
    expect(screen.queryByTestId("recent-search-grain")).toBeNull();
    fireEvent.click(screen.getByTestId("recent-search-serif posters"));
    expect(router.push).toHaveBeenCalledWith("/search?q=serif%20posters");
    fireEvent.change(field, { target: { value: "risograph" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.body && (c.body as { q: string }).q === "risograph")).toBe(true));
  });

  it("removes one and clears all", async () => {
    render(wrap(<Nav />));
    fireEvent.focus(screen.getByTestId("nav-search"));
    await waitFor(() => expect(screen.getByTestId("recent-searches")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Remove grain from recent searches" }));
    await waitFor(() => expect(screen.queryByTestId("recent-search-grain")).toBeNull());
    fireEvent.click(screen.getByTestId("recent-searches-clear"));
    await waitFor(() => expect(screen.queryByTestId("recent-searches")).toBeNull());
  });
});
