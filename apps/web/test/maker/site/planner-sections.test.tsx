import type { SitePlan, SiteState } from "@stash/schema";
import { SITE_SECTIONS_MAX, SITE_SPEC_KEPT_WARNINGS, SitePlanSchema, SiteStateSchema } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteApiError, siteApi } from "@/maker/site/client";
import { setFramePage } from "@/maker/site/frame-view";
import { BUILT_PALETTE_TITLE } from "@/maker/site/plan";
import { sectionAtPick } from "@/maker/site/section-at-pick";
import { getSiteSelectionEntry, setSiteSelection, type SelectionWhere } from "@/maker/site/selection-store";
import { SiteEditor } from "@/maker/site/SiteEditor";
import { SitePlanner } from "@/maker/site/SitePlanner";
import { planKey, usePlan } from "@/maker/site/usePlan";
import { siteKey } from "@/maker/site/useSite";
import { EMPTY_PLAN, HOME_PAGE, jsonRes, makeQc, resetSiteUi, settle, siteVer, TWO_PAGES } from "./ui-helpers";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-6" },
  sendChat: vi.fn(),
}));
vi.mock("@/agent-ui/store", async (orig) => ({
  ...(await orig<typeof import("@/agent-ui/store")>()),
  useChatSession: () => chat.session,
  getSession: () => chat.session,
  sendChat: chat.sendChat,
  restoreThread: vi.fn(),
  ensureThreads: vi.fn(),
  refreshThreads: vi.fn(),
}));
vi.mock("@/maker/brand/data", async (orig) => ({
  ...(await orig<typeof import("@/maker/brand/data")>()),
  useItemTitles: (ids: readonly string[]) => new Map(ids.map((id) => [id, `Title ${id}`])),
}));

const MAKE = `m_${"c".repeat(32)}`;
const OWNER = "frame-owner";
const SIX: [string, string][] = [["hero", "Hero"], ["gallery", "Work"], ["about", "About"], ["services", "Services"], ["quote", "Quote"], ["contact", "Contact"]];
const sec = (key: string | undefined, name: string) => ({ ...(key ? { key } : {}), name, html: `<section><p>${name}</p></section>` });

const buildVer = (rev: number, pages = HOME_PAGE) => siteVer(rev, { kind: "build", source: "spec", pages });
const pickSite = (rev = 3, legacy = false): SiteState =>
  ({
    makeId: MAKE, title: "Drop", canvasId: "c1", frameId: OWNER, rev, pages: TWO_PAGES, versions: [buildVer(rev, TWO_PAGES)], lastExport: null,
    spec: {
      title: "Drop", lang: "en", palette: [], fontItemIds: [], mode: "static",
      header: { html: `<nav>Drop</nav>` }, footer: { html: `<p>Contact</p>` },
      pages: [
        { path: "index", title: "Home", sections: [sec("hero", "Hero"), sec("work", "Selected work"), sec("loose", "Loose")] },
        { path: "about", title: "About", sections: [sec(legacy ? undefined : "story", "Story")] },
      ],
    },
  }) as unknown as SiteState;

const adoptSite = (rev = 3, sections = SIX): SiteState =>
  ({
    makeId: MAKE, title: "Room", canvasId: "c1", frameId: OWNER, rev, pages: rev ? HOME_PAGE : [],
    versions: rev ? [buildVer(rev)] : [], lastExport: null,
    spec: rev ? {
      title: "Room", lang: "en", palette: ["#111111", "#EEEEEE"], fontItemIds: ["font-a"], mode: "scroll",
      header: { html: "<nav>Room</nav>" }, footer: { html: "<p>Bye</p>" },
      pages: [{ path: "index", title: "Home", sections: sections.map(([key, name]) => ({ key, name, html: `<section>${name}</section>` })) }],
    } : null,
  }) as unknown as SiteState;

const PICK_PLAN: SitePlan = {
  ...EMPTY_PLAN,
  sections: [
    { key: "hero", type: "hero", name: "Hero", brief: "Big headline", refs: [{ itemId: "img-1", role: "background" }] },
    { key: "work", type: "gallery", name: "Selected work", brief: "", refs: [] },
  ],
};
const ROW1: SitePlan = { ...EMPTY_PLAN, sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }] };

type PickOpts = { rev?: number; page?: string; surface?: "canvas" | "panel"; canvasId?: string; frameId?: string; makeId?: string };
const at = (section: string | null, shared: "header" | "footer" | null = null): SelectionWhere => ({ section, shared });
const setPick = (where: SelectionWhere | undefined, o: PickOpts = {}) =>
  setSiteSelection(
    { makeId: o.makeId ?? MAKE, rev: o.rev ?? 3, page: o.page ?? "index", stashId: "s1", tag: "h1", text: "Hero" },
    o.surface === "panel" ? { surface: "panel", canvasId: null, frameId: null } : { surface: "canvas", canvasId: o.canvasId ?? "c1", frameId: o.frameId ?? OWNER },
    where,
  );
const pick = (where: SelectionWhere | null, o: PickOpts = {}) => act(() => setPick(where ?? undefined, o));

let stored: SitePlan = EMPTY_PLAN;
const puts: SitePlan[] = [];
let gets = 0;
let holdGets = false;
let intoView: ReturnType<typeof vi.fn>;
let winScroll: ReturnType<typeof vi.fn>;

function show(opts: { state?: SiteState; plan?: SitePlan | null; qc?: QueryClient; busy?: boolean; canvasPick?: boolean; pending?: number | null } = {}) {
  const qc = opts.qc ?? makeQc();
  if (!opts.qc && opts.plan !== null) qc.setQueryData(planKey(MAKE), (stored = opts.plan ?? PICK_PLAN));
  const initState = opts.state ?? pickSite();
  qc.setQueryData(siteKey(MAKE), initState);
  const tree = (state: SiteState, busy = opts.busy ?? false, pending: number | null = opts.pending === undefined ? 0 : opts.pending) => (
    <QueryClientProvider client={qc}>
      <div data-testid="scroll-box" style={{ overflowY: "auto" }}>
        <SitePlanner makeId={MAKE} state={state} busy={busy} pendingEdits={pending} canvasPick={opts.canvasPick} />
      </div>
    </QueryClientProvider>
  );
  const view = render(tree(initState));
  return { qc, unmount: view.unmount, rerender: (state: SiteState = initState, busy?: boolean, pending?: number | null) => view.rerender(tree(state, busy, pending)) };
}

function boxes(rows: Record<string, number>) {
  const box = screen.getByTestId("scroll-box");
  const scrollTo = vi.fn();
  Object.defineProperty(box, "scrollTo", { value: scrollTo, configurable: true });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const r = (top: number, h: number) => ({ top, bottom: top + h, left: 0, right: h ? 300 : 0, width: h ? 300 : 0, height: h, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    if (this === box) return r(0, 300);
    const key = this.getAttribute("data-item-drop");
    if (key && key in rows) return r(rows[key]!, 100);
    if (this.dataset.testid === "site-plan-picked" && "__strip" in rows) return r(rows.__strip!, 34);
    return r(0, 0);
  });
  return { scrollTo };
}

const strip = () => screen.queryByTestId("site-plan-picked");
const pickedName = () => screen.getByTestId("site-plan-picked-name").textContent;
const noRow = () => screen.queryByTestId("site-plan-picked-no-row");
const adoptLine = () => screen.queryByTestId("site-plan-adopt");
const adoptAdd = () => screen.getByTestId("site-plan-adopt-add") as HTMLButtonElement;
const buildBtn = () => screen.getByTestId("site-plan-build") as HTMLButtonElement;
const confirmGo = () => screen.getByTestId("site-plan-build-confirm-go") as HTMLButtonElement;
const confirmShown = () => screen.queryByTestId("site-plan-build-confirm");

beforeEach(() => {
  stored = EMPTY_PLAN;
  puts.length = 0;
  gets = 0;
  holdGets = false;
  chat.session.busy = false;
  chat.session.turns = [];
  chat.sendChat.mockReset();
  intoView = vi.fn();
  winScroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: intoView, configurable: true });
  vi.stubGlobal("scrollTo", winScroll);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/site/plan")) {
      if (init?.method === "PUT") { stored = SitePlanSchema.parse(JSON.parse(String(init.body))); puts.push(stored); }
      else { gets++; if (holdGets) return new Promise<Response>(() => {}); }
      return jsonRes({ plan: stored });
    }
    if (url.endsWith("/site")) return jsonRes(adoptSite());
    if (url.startsWith("/api/fonts")) return jsonRes({ fonts: [] });
    return new Response("{}", { status: 404 });
  }));
});
afterEach(() => { vi.useRealTimers(); resetSiteUi(); });

describe("sectionAtPick resolver", () => {
  const entry = (where: SelectionWhere | undefined, o: PickOpts = {}) => { setPick(where, o); return getSiteSelectionEntry(); };
  const run = (e: ReturnType<typeof entry>, state: SiteState | null = pickSite(), showing: string | null = "index") => sectionAtPick({ entry: e, state, showing });

  it("names a built section and shared parts", () => {
    expect(run(entry(at("work")))).toMatchObject({ kind: "section", key: "work", name: "Selected work" });
    expect(run(entry(at(null, "header")))).toMatchObject({ kind: "shared", part: "header" });
    expect(run(entry(at(null, "footer")))).toMatchObject({ kind: "shared", part: "footer" });
  });

  it("fails closed on panel, other canvas/frame/make/rev/page/key, legacy, missing where/state", () => {
    const cases: [ReturnType<typeof entry>, SiteState | null | undefined, string | null | undefined][] = [
      [entry(at("hero"), { surface: "panel" }), undefined, undefined],
      [entry(at("hero"), { canvasId: "c2" }), undefined, undefined],
      [entry(at("hero"), { frameId: "frame-page-view" }), undefined, undefined],
      [entry(at("hero"), { makeId: `m_${"d".repeat(32)}` }), undefined, undefined],
      [entry(at("hero"), { rev: 2 }), undefined, undefined],
      [entry(at("hero")), pickSite(), "about"],
      [entry(at("story")), undefined, undefined],
      [entry(at("nope")), undefined, undefined],
      [entry(at("hero")), pickSite(3, true), undefined],
      [entry(undefined), undefined, undefined],
      [entry(at("hero")), null, undefined],
      [entry(at("hero")), pickSite(), null],
      [entry(at("hero")), pickSite(0), undefined],
      [null, undefined, undefined],
    ];
    for (const [e, st, pg] of cases) expect(run(e, st === undefined ? pickSite() : st, pg === undefined ? "index" : pg)).toBeNull();
  });
});

describe("Picked strip & section reveal", () => {
  it("shows read-only strip for built section, no-row message, and shared header/footer", async () => {
    show();
    expect(strip()).toBeNull();
    await pick(at("work"));
    expect(pickedName()).toBe("Selected work");
    expect(noRow()).toBeNull();
    expect(strip()!.textContent).toBe("Picked:Selected work");
    expect(strip()!.querySelector("button, input, [data-item-drop]")).toBeNull();
    expect(strip()!.closest("[data-item-drop]")).toBeNull();

    await pick(at("loose"));
    expect(pickedName()).toBe("Loose");
    expect(noRow()!.textContent).toBe("not in the sections list yet");
    expect(screen.getByTestId("site-plan-picked-name").parentElement!.contains(noRow())).toBe(false);
    expect(strip()!.className).toContain("flex-col");

    await pick(at(null, "header"));
    expect(pickedName()).toBe("Shared header");
    await pick(at(null, "footer"));
    expect(pickedName()).toBe("Shared footer");
    expect(noRow()).toBeNull();

    cleanup();
    show({ plan: { ...PICK_PLAN, sections: [] } });
    await pick(at("hero"));
    expect(pickedName()).toBe("Hero");
    expect(noRow()).not.toBeNull();
  });

  it("hides strip for panel, other frame, rev/page change, legacy site, cleared pick, canvasPick=false, or 404", async () => {
    const { qc, rerender } = show();
    await pick(at("hero"), { surface: "panel" });
    expect(strip()).toBeNull();
    await pick(at("hero"), { frameId: "frame-page-view" });
    expect(strip()).toBeNull();
    await pick(at("hero"));
    expect(strip()).not.toBeNull();
    rerender(pickSite(4));
    expect(strip()).toBeNull();
    rerender(pickSite(3));
    expect(strip()).not.toBeNull();
    act(() => setFramePage(OWNER, "about"));
    expect(strip()).toBeNull();
    act(() => setFramePage(OWNER, "index"));
    expect(strip()).not.toBeNull();
    rerender(pickSite(3, true));
    expect(strip()).toBeNull();
    rerender(pickSite(3));
    act(() => setSiteSelection(null));
    expect(strip()).toBeNull();

    await pick(at("work"));
    vi.spyOn(siteApi, "state").mockRejectedValue(new SiteApiError(404, "no such make"));
    await act(async () => void (await qc.refetchQueries({ queryKey: siteKey(MAKE) })));
    await settle();
    expect(qc.getQueryData(siteKey(MAKE))).toBeTruthy();
    expect(strip()).toBeNull();

    cleanup();
    show({ canvasPick: false });
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    await pick(at("work"));
    expect(strip()).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("updates when row is added/removed without scrolling", async () => {
    const { qc } = show();
    await pick(at("loose"));
    const { scrollTo } = boxes({ hero: 0, work: 120, loose: 500 });
    expect(noRow()).not.toBeNull();
    act(() => qc.setQueryData(planKey(MAKE), { ...PICK_PLAN, sections: [...PICK_PLAN.sections, { key: "loose", type: "text", name: "Loose", brief: "", refs: [] }] }));
    await settle();
    expect(noRow()).toBeNull();
    act(() => qc.setQueryData(planKey(MAKE), PICK_PLAN));
    await settle();
    expect(noRow()).not.toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("scrolls list box only, flashes row, preserves focus, and reveals once per pick", async () => {
    const { qc, rerender } = show();
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    const before = document.activeElement;
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await pick(at("work"));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo.mock.calls[0]![0]).toMatchObject({ top: 308 });
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBe("true");
    expect(screen.getByTestId("site-plan-section-hero").dataset.flash).toBeUndefined();
    expect(document.activeElement).toBe(before);
    expect(focus).not.toHaveBeenCalled();
    expect(intoView).not.toHaveBeenCalled();
    expect(winScroll).not.toHaveBeenCalled();

    // Plan save / poll / redraw do not re-reveal; a new pick does
    act(() => qc.setQueryData(planKey(MAKE), { ...PICK_PLAN, sections: PICK_PLAN.sections.map((s) => (s.key === "work" ? { ...s, brief: "saved" } : s)) }));
    await settle();
    rerender();
    act(() => qc.setQueryData(siteKey(MAKE), pickSite()));
    rerender(pickSite());
    await settle();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    await pick(at("work"));
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  it("only flashes an in-view row (and clears after timeout), and skips reveal while a planner field has focus", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    show();
    const { scrollTo } = boxes({ hero: 100, work: 500 });
    await pick(at("hero"));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(screen.getByTestId("site-plan-section-hero").dataset.flash).toBe("true");
    act(() => void vi.advanceTimersByTime(1700));
    expect(screen.getByTestId("site-plan-section-hero").dataset.flash).toBeUndefined();

    const input = screen.getByTestId("site-plan-name-hero") as HTMLInputElement;
    input.focus();
    await pick(at("work"));
    expect(pickedName()).toBe("Selected work");
    expect(scrollTo).not.toHaveBeenCalled();
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBeUndefined();
    expect(document.activeElement).toBe(input);
  });

  it("reveals a pre-mount pick once, waits when list has no box, re-scrolls on transient resize, and scrolls strip for no-row/shared", async () => {
    // Pre-mount pick revealed once
    await pick(at("work"));
    const protoScroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: protoScroll, configurable: true });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const r = (top: number, h: number) => ({ top, bottom: top + h, left: 0, right: 300, width: h ? 300 : 0, height: h, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
      if (this.dataset.testid === "scroll-box") return r(0, 300);
      return this.getAttribute("data-item-drop") === "work" ? r(500, 100) : r(0, 0);
    });
    const first = show();
    await settle();
    expect(pickedName()).toBe("Selected work");
    expect(protoScroll).toHaveBeenCalledTimes(1);
    first.unmount();
    show();
    await settle();
    expect(protoScroll).toHaveBeenCalledTimes(1);
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    cleanup();
    vi.restoreAllMocks();
    setSiteSelection(null);

    // Zero-size box waits for ResizeObserver, then re-adjusts transiently and disconnects
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const seen: { cb: () => void; off: boolean; on: Element[] }[] = [];
    vi.stubGlobal("ResizeObserver", class { me: (typeof seen)[number]; constructor(cb: () => void) { seen.push((this.me = { cb, off: false, on: [] })); } observe(el: Element) { this.me.on = [...this.me.on, el]; } disconnect() { this.me.off = true; } });
    show();
    const empty = boxes({});
    await act(async () => setPick(at("work")));
    expect(empty.scrollTo).not.toHaveBeenCalled();
    const open = boxes({ hero: 0, work: 500 });
    act(() => seen.find((o) => o.on.includes(screen.getByTestId("site-plan")))!.cb());
    expect(open.scrollTo).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBe("true");
    const watch = seen.at(-1)!;
    act(() => watch.cb());
    expect(open.scrollTo).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(1600));
    expect(watch.off).toBe(true);

    // No-row section and shared part scroll the strip, never flash
    vi.useRealTimers();
    cleanup();
    show();
    const s = boxes({ hero: 700, work: 800, __strip: 640 });
    await pick(at("loose"));
    expect(s.scrollTo.mock.calls[0]![0]).toMatchObject({ top: 382 });
    await pick(at(null, "footer"));
    expect(s.scrollTo).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll("[data-flash]").length).toBe(0);
  });

  it("never refetches a stale plan on picks while planner is the sole observer", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const get = vi.spyOn(siteApi, "plan").mockResolvedValue(PICK_PLAN);
    const clock = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(clock);
    qc.setQueryData(planKey(MAKE), PICK_PLAN);
    show({ qc });
    await settle();
    await pick(at("hero"));
    now.mockReturnValue(clock + 61_000);
    await pick(at("work"));
    await pick(at("work"));
    await settle();
    expect(pickedName()).toBe("Selected work");
    expect(get).toHaveBeenCalledTimes(0);
    function Second() { usePlan(MAKE); return null; }
    render(<QueryClientProvider client={qc}><Second /></QueryClientProvider>);
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("Adopt built sections & type select", () => {
  const showAdopt = (opts: Parameters<typeof show>[0] = {}) => show({ state: adoptSite(), plan: EMPTY_PLAN, ...opts });

  it("shows plural/singular counts, hides when complete or rev 0, and respects section cap", async () => {
    showAdopt();
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("6 built sections are not in this list.");
    expect(adoptAdd().textContent).toBe("Add them");
    expect(screen.queryByTestId("site-plan-empty")).toBeNull();
    const status = screen.getByTestId("site-plan-adopt-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(adoptAdd().getAttribute("aria-describedby")).toBe(screen.getByTestId("site-plan-adopt-text").id);

    cleanup();
    showAdopt({ canvasPick: false });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("6 built sections are not in this list.");

    cleanup();
    showAdopt({ plan: { ...EMPTY_PLAN, sections: SIX.slice(1).map(([key, name]) => ({ key, type: "text", name, brief: "", refs: [] })) } });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("1 built section is not in this list.");
    expect(adoptAdd().textContent).toBe("Add it");

    cleanup();
    showAdopt({ plan: { ...EMPTY_PLAN, sections: SIX.map(([key, name]) => ({ key, type: "text", name, brief: "", refs: [] })) } });
    expect(adoptLine()).toBeNull();
    cleanup();
    showAdopt({ state: adoptSite(0) });
    expect(adoptLine()).toBeNull();

    cleanup();
    const rows = Array.from({ length: SITE_SECTIONS_MAX - 2 }, (_, i) => ({ key: `text-${i + 2}`, type: "text" as const, name: `T${i}`, brief: "", refs: [] }));
    showAdopt({ plan: { ...EMPTY_PLAN, sections: rows } });
    expect(screen.getByTestId("site-plan-adopt-left").textContent).toBe(`Only 2 fit (at most ${SITE_SECTIONS_MAX} sections); 4 will be left out.`);
    fireEvent.click(adoptAdd());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.slice(-2).map((s) => s.key)).toEqual(["hero", "gallery"]);
    expect(screen.getByTestId("site-plan-adopt-left").textContent).toBe(`The list is full (at most ${SITE_SECTIONS_MAX} sections).`);
    expect(adoptAdd().disabled).toBe(true);
  });

  it("writes built sections + style in one PUT, updates picked strip and focus, and preserves existing rows/style", async () => {
    showAdopt();
    await pick(at("about"));
    expect(noRow()).not.toBeNull();
    fireEvent.click(adoptAdd());
    await waitFor(() => expect(puts).toHaveLength(1));
    await settle();
    expect(puts[0]).toEqual({
      sections: [
        { key: "hero", type: "hero", name: "Hero", brief: "", refs: [] },
        { key: "gallery", type: "gallery", name: "Work", brief: "", refs: [] },
        { key: "about", type: "text", name: "About", brief: "", refs: [] },
        { key: "services", type: "text", name: "Services", brief: "", refs: [] },
        { key: "quote", type: "quote", name: "Quote", brief: "", refs: [] },
        { key: "contact", type: "text", name: "Contact", brief: "", refs: [] },
      ],
      palette: { itemId: null, title: BUILT_PALETTE_TITLE, hexes: ["#111111", "#EEEEEE"] },
      fontItemIds: ["font-a"],
      mode: "scroll",
    });
    expect(adoptLine()).toBeNull();
    expect(noRow()).toBeNull();
    expect(screen.getByTestId("site-plan-palette-current").textContent).toContain(BUILT_PALETTE_TITLE);
    expect([...screen.getByTestId("site-plan-sections").querySelectorAll("[data-item-drop]")].map((e) => e.getAttribute("data-item-drop"))).toEqual(SIX.map(([k]) => k));
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-name-hero"));
    act(() => (document.activeElement as HTMLElement).blur());
    const { scrollTo } = boxes({ about: 500 });
    await pick(at("about"));
    expect(screen.getByTestId("site-plan-section-about").dataset.flash).toBe("true");
    expect(scrollTo).toHaveBeenCalledTimes(1);

    // Existing rows & user style preserved; keyboard activation focuses first added row
    cleanup();
    puts.length = 0;
    const old = [
      { key: "contact", type: "cta" as const, name: "Write to us", brief: "Short", refs: [{ itemId: "img-1", role: "background" as const }] },
      { key: "hero", type: "hero" as const, name: "Top", brief: "", refs: [] },
    ];
    const palette = { itemId: "pal-1", title: "Sand", hexes: ["#123456"] };
    showAdopt({ plan: { sections: old, palette, fontItemIds: [], mode: "static" } });
    adoptAdd().focus();
    fireEvent.keyDown(adoptAdd(), { key: "Enter" });
    fireEvent.click(adoptAdd());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.slice(0, 2)).toEqual(old);
    expect(puts[0]!.sections.slice(2).map((s) => s.key)).toEqual(["gallery", "about", "services", "quote"]);
    expect(puts[0]!.palette).toEqual(palette);
    expect(puts[0]!.fontItemIds).toEqual(["font-a"]);
    expect(puts[0]!.mode).toBe("static");
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("site-plan-name-gallery")));
  });

  it("never writes on mount/poll/pick, disables while busy/loading, skips stale rev, and filters kept-spec/unkeyed", async () => {
    const { qc, rerender } = showAdopt();
    const before = document.activeElement;
    rerender(adoptSite());
    act(() => void qc.invalidateQueries({ queryKey: planKey(MAKE) }));
    await waitFor(() => expect(gets).toBeGreaterThan(0));
    await pick(at("about"));
    await settle();
    expect(puts).toHaveLength(0);
    expect(document.activeElement).toBe(before);

    rerender(adoptSite(), true);
    expect(adoptAdd().disabled).toBe(true);
    rerender(adoptSite(), false);
    chat.session.busy = true;
    rerender(adoptSite(), false);
    expect(adoptAdd().disabled).toBe(true);
    chat.session.busy = false;
    rerender(adoptSite(), false);
    holdGets = true;
    act(() => void qc.invalidateQueries({ queryKey: planKey(MAKE) }));
    await waitFor(() => expect(adoptAdd().disabled).toBe(true));
    fireEvent.click(adoptAdd());
    expect(puts).toHaveLength(0);
    holdGets = false;

    // Stale rev click writes nothing
    cleanup();
    const stale = showAdopt({ state: adoptSite(3, [["old", "Old"]]) });
    act(() => { stale.qc.setQueryData(siteKey(MAKE), adoptSite(4, [["new", "New"]])); fireEvent.click(adoptAdd()); });
    await settle();
    expect(puts).toHaveLength(0);

    // Loading state hides adopt line
    cleanup();
    showAdopt({ plan: null });
    expect(screen.getByTestId("site-plan-loading")).not.toBeNull();
    expect(adoptLine()).toBeNull();

    // Kept-spec restore hides adopt line; ordinary restore and mixed keyed/unkeyed offer keyed sections
    const restore = (warnings: string[]) => SiteStateSchema.parse({
      ...adoptSite(4, [["current-spec-only", "Other build"]]),
      versions: [{ ...buildVer(4), kind: "restore", fromRev: 1, warnings }, buildVer(3), buildVer(1)],
    });
    cleanup();
    showAdopt({ state: restore([SITE_SPEC_KEPT_WARNINGS[0]!]) });
    expect(adoptLine()).toBeNull();
    expect(screen.getByTestId("site-plan-adopt-status").textContent).toBe("");

    cleanup();
    showAdopt({ state: restore([]) });
    fireEvent.click(adoptAdd());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.map((s) => s.key)).toEqual(["current-spec-only"]);

    cleanup();
    puts.length = 0;
    const mixed = adoptSite(3);
    showAdopt({
      state: { ...mixed, spec: { ...mixed.spec!, pages: [{ path: "index", title: "Home", sections: [sec("hero", "Hero"), sec(undefined, "Legacy"), sec("about", "About")] }] } } as SiteState,
    });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("2 built sections are not in this list.");
    fireEvent.click(adoptAdd());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.map((s) => s.key)).toEqual(["hero", "about"]);

    // New site version refetches plan before adopting
    cleanup();
    puts.length = 0;
    const oldPlan: SitePlan = { ...EMPTY_PLAN, sections: SIX.slice(0, 4).map(([key, name]) => ({ key, type: "text", name: `Old ${name}`, brief: "", refs: [] })) };
    const view = showAdopt({ plan: oldPlan });
    expect(adoptLine()!.textContent).toContain("2 built sections");
    stored = EMPTY_PLAN;
    act(() => void view.qc.setQueryData(siteKey(MAKE), adoptSite(4)));
    view.rerender(adoptSite(4));
    await waitFor(() => expect(adoptLine()!.textContent).toContain("6 built sections"));
    fireEvent.click(adoptAdd());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.map((s) => s.key)).toEqual(SIX.map(([k]) => k));
  });

  it("type select offers all types, saves only type, and disables while locked", async () => {
    const { rerender } = showAdopt({ plan: { ...EMPTY_PLAN, sections: [{ key: "intro", type: "text", name: "Intro", brief: "b", refs: [] }] } });
    fireEvent.click(screen.getByTestId("site-plan-toggle-intro"));
    const select = screen.getByTestId("site-plan-type-intro") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Hero", "Features", "Gallery / work", "Text", "Testimonial / quote", "Call to action", "Footer"]);
    fireEvent.change(select, { target: { value: "quote" } });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections).toEqual([{ key: "intro", type: "quote", name: "Intro", brief: "b", refs: [] }]);
    rerender(adoptSite(), true);
    expect((screen.getByTestId("site-plan-type-intro") as HTMLSelectElement).disabled).toBe(true);
  });
});

describe("Build from plan confirm & rev binding", () => {
  const showBuild = (opts: Parameters<typeof show>[0] = {}) => show({ state: adoptSite(), plan: ROW1, ...opts });
  function mountEditor(variant: "panel" | "page", state: SiteState) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    const qc = makeQc();
    qc.setQueryData(planKey(MAKE), (stored = ROW1));
    qc.setQueryData(siteKey(MAKE), state);
    render(<QueryClientProvider client={qc}><SiteEditor makeId={MAKE} variant={variant} /></QueryClientProvider>);
    if (variant === "page") fireEvent.click(screen.getByTestId("site-side-tab-details"));
    return qc;
  }

  it("asks on built site, restores focus on Cancel/Escape, sends on Rebuild, and single-clicks on rev 0", async () => {
    const { rerender } = showBuild();
    fireEvent.click(buildBtn());
    expect(confirmShown()!.getAttribute("role")).toBe("group");
    expect(screen.getByTestId("site-plan-build-confirm-text").textContent).toContain("rebuilt as one page");
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-build-confirm-cancel"));
    fireEvent.click(screen.getByTestId("site-plan-build-confirm-cancel"));
    await waitFor(() => expect(document.activeElement).toBe(buildBtn()));
    expect(chat.sendChat).not.toHaveBeenCalled();

    fireEvent.click(buildBtn());
    fireEvent.keyDown(confirmGo(), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(buildBtn()));

    fireEvent.click(buildBtn());
    chat.session.busy = true;
    fireEvent.click(confirmGo());
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();

    chat.session.busy = false;
    rerender(adoptSite());
    fireEvent.click(buildBtn());
    fireEvent.click(confirmGo());
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
    expect(String(chat.sendChat.mock.calls[0]![1])).toContain("from my site plan");

    cleanup();
    chat.sendChat.mockReset();
    showBuild({ state: adoptSite(0) });
    fireEvent.click(buildBtn());
    expect(confirmShown()).toBeNull();
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
  });

  it("closes confirm on rev/targeted-edit changes and rejects stale cache clicks", async () => {
    const { qc, rerender } = showBuild({ state: adoptSite(3) });
    fireEvent.click(buildBtn());
    const next = adoptSite(4, [["new", "New"]]);
    act(() => void qc.setQueryData(siteKey(MAKE), next));
    rerender(next);
    expect(confirmShown()).toBeNull();

    // Stale confirm click after cache bumped sends nothing and keeps confirm for new rev
    fireEvent.click(buildBtn());
    act(() => { qc.setQueryData(siteKey(MAKE), adoptSite(5)); fireEvent.click(confirmGo()); });
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();

    // Targeted edit closes confirm and keeps it closed
    rerender(adoptSite(5), false, 0);
    expect(confirmShown()).not.toBeNull();
    rerender(adoptSite(5), false, 1);
    expect(confirmShown()).toBeNull();
    expect(screen.getByTestId("site-plan-targeted")).not.toBeNull();
    rerender(adoptSite(5), false, null);
    rerender(adoptSite(5), false, 0);
    expect(confirmShown()).toBeNull();

    // Rev-0 click after cache bumped asks instead of sending
    cleanup();
    const zero = showBuild({ state: adoptSite(0) });
    act(() => { zero.qc.setQueryData(siteKey(MAKE), adoptSite(1)); fireEvent.click(buildBtn()); });
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();
    zero.rerender(adoptSite(1));
    expect(confirmShown()).not.toBeNull();
  });

  it("binds confirm rev across real SiteEditor panel and page mounts and consumes kept question once", async () => {
    const qc1 = mountEditor("panel", adoptSite(3));
    fireEvent.click(await screen.findByTestId("site-plan-build"));
    expect(confirmShown()).not.toBeNull();
    act(() => void qc1.setQueryData(siteKey(MAKE), adoptSite(4, [["new", "New"]])));
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 4"));
    expect(confirmShown()).toBeNull();
    fireEvent.click(buildBtn());
    fireEvent.click(confirmGo());
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));

    cleanup();
    chat.sendChat.mockReset();
    const qc2 = mountEditor("page", adoptSite(0));
    const btn = await screen.findByTestId("site-plan-build");
    act(() => { qc2.setQueryData(siteKey(MAKE), adoptSite(1)); fireEvent.click(btn); });
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 1"));
    expect(confirmShown()).not.toBeNull();
    expect(chat.sendChat).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-build-confirm-cancel"));
    fireEvent.click(confirmGo());
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));

    // Kept question is consumed once across remount
    cleanup();
    const qc3 = mountEditor("page", adoptSite(0));
    const btn3 = await screen.findByTestId("site-plan-build");
    act(() => { qc3.setQueryData(siteKey(MAKE), adoptSite(1)); fireEvent.click(btn3); });
    await waitFor(() => expect(confirmShown()).not.toBeNull());
    cleanup();
    mountEditor("page", adoptSite(1));
    await screen.findByTestId("site-plan-build");
    expect(confirmShown()).toBeNull();
  });
});
