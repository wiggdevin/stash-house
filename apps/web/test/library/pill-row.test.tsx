import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FacetsResponse, Pill } from "@stash/schema";
import { qc, wrap } from "./_ui";

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }));
const search = vi.hoisted(() => ({ params: "", path: "/" }));
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => search.path, useSearchParams: () => new URLSearchParams(search.params) }));
vi.mock("next/link", () => ({ default: ({ scroll: _s, prefetch: _p, ...p }: Record<string, unknown>) => <a {...p} /> }));

const { PillRow, pillHref } = await import("@/library/pills/PillRow");
const { pillCount, visiblePills } = await import("@/library/pills/use-pills");
const { Nav } = await import("@/library/Nav");

const pill = (slug: string, position: string, extra: Partial<Pill> = {}): Pill => ({
  id: `pill_${slug}`, slug, label: slug === "all" ? "All" : slug[0]!.toUpperCase() + slug.slice(1),
  source: "builtin", filter: slug === "all" ? {} : { kinds: [slug as "image"] }, hidden: false, position, ...extra,
});
const FACETS: FacetsResponse = { total: 12345, kinds: [{ kind: "image", count: 900 }, { kind: "video", count: 12 }], types: [], sources: [], colors: [], boards: [], made: 0, favorites: 0 };

let pills: Pill[], searches: { q: string; at: string }[], calls: { method: string; url: string; body: unknown }[];

beforeEach(() => {
  pills = [pill("all", "a0"), pill("image", "a1"), pill("video", "a2", { hidden: true }), pill("mood", "a3", { source: "saved", filter: { q: "mood" }, label: "Mood" })];
  searches = [{ q: "serif posters", at: "2026-12-07T00:00:00Z" }, { q: "grain", at: "2026-12-06T00:00:00Z" }];
  calls = []; FACETS.types = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET", body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const ok = (b: unknown, status = 200) => Response.json(b, { status });
    if (url.startsWith("/api/facets")) return ok(FACETS);
    if (url === "/api/pills" && method === "GET") return ok({ pills });
    if (url === "/api/pills" && method === "POST") {
      const b = body as { label: string; filter: Pill["filter"] };
      const p = pill("grain-studies", "a9", { label: b.label, filter: b.filter, source: "saved" });
      pills = [...pills, p]; return ok({ pill: p }, 201);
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
  }));
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); router.push.mockReset(); router.replace.mockReset(); search.params = ""; search.path = "/"; });

describe("pill helpers & PillRow", () => {
  it("computes hrefs, visible sorting, and builtin counts", () => {
    expect([pillHref("all"), pillHref("image")]).toEqual(["/", "/?tab=image"]);
    const list = [pill("b", "a2"), pill("a", "a1"), pill("h", "a3", { hidden: true })];
    expect([visiblePills(list, "all").map((p) => p.slug), visiblePills(list, "h").map((p) => p.slug)]).toEqual([["a", "b"], ["a", "b", "h"]]);
    expect([pillCount(pill("all", "a0"), FACETS), pillCount(pill("image", "a1"), FACETS), pillCount(pill("gif", "a1"), FACETS), pillCount(pill("mood", "a1", { source: "saved", filter: { q: "x" } }), FACETS), pillCount(pill("all", "a0"), undefined)]).toEqual([12345, 900, 0, null, null]);
  });

  it("renders links, active state, counts, hides empty/hidden builtins unless active, and filters type chips", async () => {
    const horizontal = vi.spyOn(Element.prototype, "scrollLeft", "set");
    render(wrap(<PillRow active="image" initial={pills} />));
    expect([screen.getByTestId("pill-all").getAttribute("href"), screen.getByTestId("pill-image").getAttribute("href"), screen.getByTestId("pill-image").getAttribute("aria-current"), screen.getByTestId("pill-all").getAttribute("aria-current"), screen.queryByTestId("pill-video")]).toEqual(["/", "/?tab=image", "page", null, null]);
    await waitFor(() => expect(screen.getByLabelText("12345 items").textContent).toBe("12.3K"));
    await waitFor(() => expect(horizontal).toHaveBeenCalled());
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();

    cleanup(); pills = [...pills, pill("gif", "a4")];
    render(wrap(<PillRow active="all" initial={pills} />));
    expect(screen.getByTestId("pill-gif")).toBeTruthy();
    await waitFor(() => expect(screen.queryByTestId("pill-gif")).toBeNull());
    cleanup();
    render(wrap(<PillRow active="gif" initial={pills} />));
    await waitFor(() => expect(screen.getByLabelText("12345 items")).toBeTruthy());
    expect(screen.getByTestId("pill-gif")).toBeTruthy();

    cleanup(); FACETS.types = [{ type: "logo", count: 3 }, { type: "photo", count: 0 }];
    render(wrap(<PillRow active="all" initial={pills} query={{}} />));
    const logo = await screen.findByTestId("type-logo");
    expect([logo.textContent, screen.queryByTestId("type-photo"), !!screen.getByTestId("pill-mood")]).toEqual(["Logos3", null, true]);

    cleanup(); FACETS.types = [];
    render(wrap(<PillRow active="all" initial={pills} query={{ type: "ui" }} />));
    const ui = await screen.findByTestId("type-ui");
    expect([ui.getAttribute("aria-current"), ui.getAttribute("href"), screen.getByTestId("pill-all").getAttribute("aria-current")]).toEqual(["page", "/", null]);
    await waitFor(() => expect(within(ui).getByLabelText("0 items")).toBeTruthy());
  });

  it("scrolls selected type once after late counts and on selection change, never vertically or on same-selection refetch", async () => {
    const horizontal = vi.spyOn(Element.prototype, "scrollLeft", "set"), vertical = vi.spyOn(Element.prototype, "scrollTop", "set"), winScroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    pills = [...pills, pill("gif", "a4")]; FACETS.types = [{ type: "logo", count: 2 }, { type: "photo", count: 1 }];
    const baseFetch = globalThis.fetch;
    let release!: () => void; const pending = new Promise<void>((r) => { release = r; });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { if (url === "/api/facets") await pending; return baseFetch(url, init); }));
    const client = qc();
    const { rerender } = render(wrap(<PillRow active="all" initial={pills} query={{ type: "logo" }} />, client));
    await waitFor(() => expect(within(screen.getByTestId("type-logo")).getByLabelText("2 items")).toBeTruthy());
    expect([!!screen.getByTestId("pill-gif"), horizontal.mock.calls.length]).toEqual([true, 0]);
    release();
    await waitFor(() => expect(screen.queryByTestId("pill-gif")).toBeNull());
    await waitFor(() => expect(horizontal).toHaveBeenCalledTimes(1));
    expect(horizontal.mock.contexts).toEqual([screen.getByRole("navigation", { name: "Library filters" })]);
    horizontal.mockClear();
    FACETS.types = [{ type: "logo", count: 3 }, { type: "photo", count: 1 }];
    await act(async () => { await client.invalidateQueries({ queryKey: ["facets"] }); });
    await waitFor(() => expect(within(screen.getByTestId("type-logo")).getByLabelText("3 items")).toBeTruthy());
    expect(horizontal).not.toHaveBeenCalled();
    rerender(wrap(<PillRow active="all" initial={pills} query={{ type: "photo" }} />, client));
    await waitFor(() => expect(within(screen.getByTestId("type-photo")).getByLabelText("1 items")).toBeTruthy());
    await waitFor(() => expect(horizontal).toHaveBeenCalledTimes(1));
    expect([vertical.mock.calls.length, winScroll.mock.calls.length, (Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>).mock.calls.length]).toEqual([0, 0, 0]);
  });

  it("keeps other filters on type links, resets paging, and creates/edits/deletes pills with menu error & Escape handling", async () => {
    FACETS.types = [{ type: "motion", count: 2 }];
    render(wrap(<PillRow active="mood" initial={pills} query={{ tab: "mood", type: "logo", q: "screen", kind: "video", board: "made", favorite: "1", limit: 60 }} />));
    const chip = await screen.findByTestId("type-motion");
    expect(Object.fromEntries(new URL(chip.getAttribute("href")!, "http://localhost").searchParams)).toEqual({ tab: "mood", type: "motion", q: "screen", kind: "video", board: "made", favorite: "1" });
    expect(calls.some((c) => c.url.startsWith("/api/facets?") && new URL(c.url, "http://localhost").searchParams.get("tab") === "mood")).toBe(true);
    expect([screen.getByTestId("pill-image").getAttribute("href"), screen.getByTestId("pill-mood").getAttribute("aria-current")]).toEqual(["/?tab=image", "page"]);

    cleanup(); FACETS.types = [];
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit filters" }));
    fireEvent.click(screen.getByTestId("pill-new"));
    const save = screen.getByTestId("pill-new-save") as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Filter name"), { target: { value: "Grain studies" } });
    expect(save.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("pill-new-kind-image"));
    fireEvent.change(screen.getByLabelText("Search words (optional)"), { target: { value: " grain " } });
    fireEvent.click(save);
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/?tab=grain-studies", { scroll: false }));
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ label: "Grain studies", filter: { kinds: ["image"], q: "grain" } });

    cleanup();
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-image"));
    const menu = screen.getByTestId("pill-menu");
    expect([(within(menu).getByTestId("pill-hide-all") as HTMLButtonElement).disabled, (within(menu).getByTestId("pill-left-all") as HTMLButtonElement).disabled, within(menu).queryByTestId("pill-delete-image")]).toEqual([true, true, null]);
    fireEvent.click(within(menu).getByRole("button", { name: "Move Image right" }));
    await waitFor(() => expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ url: "/api/pills/pill_image", body: { before: "pill_video" } }));
    fireEvent.click(within(menu).getByRole("button", { name: "Show Video" }));
    await waitFor(() => expect(screen.getByTestId("pill-video")).toBeTruthy());
    fireEvent.click(within(menu).getByRole("button", { name: "Rename Mood" }));
    fireEvent.keyDown(screen.getByLabelText("New name for Mood"), { key: "Escape" });
    expect([!!screen.queryByTestId("pill-menu"), screen.queryByLabelText("New name for Mood")]).toEqual([true, null]);
    fireEvent.click(within(menu).getByRole("button", { name: "Rename Mood" }));
    fireEvent.change(screen.getByLabelText("New name for Mood"), { target: { value: "Moods" } });
    fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(screen.getByTestId("pill-mood").textContent).toBe("Moods"));
    fireEvent.click(within(menu).getByRole("button", { name: "Delete Moods" }));
    await waitFor(() => expect(screen.queryByTestId("pill-mood")).toBeNull());
    expect(router.replace).not.toHaveBeenCalled();

    cleanup(); search.params = "tab=mood"; pills = [pill("all", "a0"), pill("image", "a1"), pill("mood", "a3", { source: "saved", filter: { q: "mood" }, label: "Mood" })];
    render(wrap(<PillRow active="mood" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-mood"));
    fireEvent.click(within(screen.getByTestId("pill-menu")).getByRole("button", { name: "Delete Mood" }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/", { scroll: false }));

    cleanup(); pills = [pill("all", "a0"), pill("image", "a1"), pill("mood", "a3", { source: "saved", filter: { q: "mood" }, label: "Mood" })];
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => init?.method === "PATCH" ? Response.json({ error: "the neighbour pill is gone" }, { status: 409 }) : init?.method === "DELETE" ? Response.json({ error: "that saved filter was already removed" }, { status: 409 }) : base(url, init)));
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.contextMenu(screen.getByTestId("pill-image"));
    const m2 = screen.getByTestId("pill-menu");
    fireEvent.click(within(m2).getByRole("button", { name: "Hide Image" }));
    await waitFor(() => expect(within(m2).getByRole("alert").textContent).toMatch(/neighbour pill is gone/));
    fireEvent.click(within(m2).getByRole("button", { name: "Delete Mood" }));
    await waitFor(() => expect(within(m2).getByRole("alert").textContent).toMatch(/already removed/));
    expect(within(m2).getAllByRole("alert")).toHaveLength(1);
  });
});

describe("Pill menu focus", () => {
  it("keeps keyboard focus through rename, hide, move, delete and Back", async () => {
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit filters" }));
    const id = (name: string) => screen.getByTestId(name), focused = () => document.activeElement?.getAttribute("data-testid");
    const press = (name: string) => { act(() => id(name).focus()); fireEvent.click(id(name)); };
    press("pill-rename-mood");
    // A handled Escape must not reach the grid hotkey that closes the whole tray.
    expect(fireEvent.keyDown(id("pill-rename-input-mood"), { key: "Escape" })).toBe(false);
    expect(focused()).toBe("pill-rename-mood");
    press("pill-hide-image");
    expect(id("pill-hide-image").getAttribute("aria-pressed")).toBeNull();
    await screen.findByRole("button", { name: "Show Image" });
    expect(focused()).toBe("pill-hide-image");
    vi.mocked(fetch).mockImplementationOnce(async () => { pills = pills.map(p => p.id === "pill_image" ? { ...p, position: "Z" } : p); return Response.json({ pill: pills[1] }); });
    press("pill-left-image");
    await waitFor(() => expect(focused()).toBe("pill-rename-image"));
    expect((id("pill-left-image") as HTMLButtonElement).disabled).toBe(true);
    press("pill-delete-mood");
    await waitFor(() => expect(screen.queryByTestId("pill-manage-mood")).toBeNull());
    expect(focused()).toBe("pill-rename-video");
    press("pill-new");
    expect(focused()).toBe("pill-new-label");
    press("pill-new-cancel");
    expect(focused()).toBe("pill-new");
  });
});

describe("Pill menu focus across rows", () => {
  it("follows the pill moved last, not one moved before it", async () => {
    render(wrap(<PillRow active="all" initial={pills} />));
    fireEvent.click(screen.getByRole("button", { name: "Edit filters" }));
    const order = () => screen.getAllByTestId(/^pill-manage-/).map(li => li.dataset.testid!.slice("pill-manage-".length));
    const move = async (slug: string, position: string, expected: string[], focus: string) => {
      const button = screen.getByTestId(`pill-right-${slug}`);
      vi.mocked(fetch).mockImplementationOnce(async () => {
        pills = pills.map(p => p.slug === slug ? { ...p, position } : p);
        button.blur(); // Browsers do this when the pressed button is moved or disabled. jsdom does not.
        return Response.json({ pill: pills.find(p => p.slug === slug) });
      });
      act(() => button.focus()); fireEvent.click(button);
      await waitFor(() => expect(order()).toEqual(expected));
      await waitFor(() => expect(document.activeElement?.getAttribute("data-testid")).toBe(focus));
    };
    await move("image", "a25", ["all", "video", "image", "mood"], "pill-right-image");
    await move("video", "a5", ["all", "image", "mood", "video"], "pill-rename-video");
  });
});

describe("Nav recent searches & New breakpoint", () => {
  it.each([["/inbox", "Inbox"], ["/boards", "Boards (B)"], ["/b/x", "Boards (B)"], ["/new", "New item"], ["/inspiration", "Inspiration"], ["/motion/1", "Motion"]])("marks %s as the current page", (path, name) => {
    search.path = path;
    const { container } = render(wrap(<Nav />));
    expect([...container.querySelectorAll('[aria-current="page"]')].map(a => a.getAttribute("aria-label") ?? a.firstChild!.textContent!.trim())).toEqual([name]);
  });

  it("shows Motion only to whoever may use the agents", () => {
    const nav = (agent: boolean) => wrap(<AgentCapabilityProvider capabilities={{ agent, generation: false, authorityKey: null }}><Nav /></AgentCapabilityProvider>);
    render(nav(true));
    expect(screen.getByTestId("nav-motion").getAttribute("href")).toBe("/motion");
    cleanup(); render(nav(false));
    expect(screen.queryByTestId("nav-motion")).toBeNull();
    expect(screen.getByTestId("nav-inspiration")).toBeTruthy();
  });

  it("filters, submits, removes and clears recent searches, and aligns New link breakpoint with menu", async () => {
    render(wrap(<><Nav /><GlobalAgentDock /></>));
    expect(screen.getByTestId("nav-pill").querySelector("textarea,input")).toBeNull();
    const shownFrom = /\b(sm|md|lg|xl):inline-flex\b/.exec(screen.getByTestId("nav-new").className)?.[1];
    const menuHiddenFrom = /\b(sm|md|lg|xl):hidden\b/.exec(screen.getByTestId("nav-menu").parentElement!.className)?.[1];
    expect(menuHiddenFrom).toBeDefined();
    expect(shownFrom).toBe(menuHiddenFrom);

    const field = screen.getByTestId("nav-search");
    fireEvent.focus(field);
    await waitFor(() => expect(screen.getByTestId("recent-searches")).toBeTruthy());
    fireEvent.change(field, { target: { value: "ser" } });
    expect(screen.queryByTestId("recent-search-grain")).toBeNull();
    fireEvent.change(field, { target: { value: "" } });
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(router.push).toHaveBeenCalledWith("/search?q=serif%20posters");
    fireEvent.change(field, { target: { value: "risograph" } });
    fireEvent.submit(field.closest("form")!);
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && (c.body as { q?: string })?.q === "risograph")).toBe(true));

    fireEvent.change(field, { target: { value: "" } }); fireEvent.focus(field);
    fireEvent.click(screen.getByRole("button", { name: "Remove grain from recent searches" }));
    await waitFor(() => expect(screen.queryByTestId("recent-search-grain")).toBeNull());
    fireEvent.click(screen.getByTestId("recent-searches-clear"));
    await waitFor(() => expect(screen.queryByTestId("recent-searches")).toBeNull());
  });
});
