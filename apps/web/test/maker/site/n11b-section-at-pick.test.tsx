/**
 * N11b (fix batch 1): the sections list answers a canvas pick. The planner names the picked section in a strip pinned
 * at the top of its Sections block, and the row of a new pick comes into view inside the list's own scroll container
 * with a short highlight: once per pick, never moving focus, never while a planner field has focus, never scrolling
 * the page. The planner reads the plan it already holds: a pick or re-pick never fetches the plan.
 */
import type { SitePlan, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SiteApiError, siteApi } from "@/maker/site/client";
import { __resetFrameViews, setFramePage } from "@/maker/site/frame-view";
import { sectionAtPick } from "@/maker/site/section-at-pick";
import { getSiteSelectionEntry, setSiteSelection, type SelectionWhere } from "@/maker/site/selection-store";
import { SitePlanner } from "@/maker/site/SitePlanner";
import { planKey, usePlan } from "@/maker/site/usePlan";
import { siteKey } from "@/maker/site/useSite";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-5" },
}));
vi.mock("@/agent-ui/store", () => ({ useChatSession: () => chat.session, getSession: () => chat.session, sendChat: vi.fn() }));
// Reference titles are mocked (no library in CI).
vi.mock("@/maker/brand/data", async (orig) => ({
  ...(await orig<typeof import("@/maker/brand/data")>()),
  useItemTitles: (ids: readonly string[]) => new Map(ids.map((id) => [id, `Title ${id}`])),
}));

const MAKE = `m_${"c".repeat(32)}`;
const OWNER = "frame-owner";
const PAGES = [
  { path: "index", title: "Home", file: "index.html" },
  { path: "about", title: "About", file: "about.html" },
];
const sec = (key: string | undefined, name: string) => ({ ...(key ? { key } : {}), name, html: `<section><p>${name}</p></section>` });
const spec = (legacy = false) => ({
  title: "Drop",
  lang: "en",
  palette: [],
  fontItemIds: [],
  mode: "static",
  header: { html: `<nav>Drop</nav>` },
  footer: { html: `<p>Contact</p>` },
  pages: [
    { path: "index", title: "Home", sections: [sec("hero", "Hero"), sec("work", "Selected work"), sec("loose", "Loose")] },
    { path: "about", title: "About", sections: [sec(legacy ? undefined : "story", "Story")] },
  ],
});
const version = (rev: number): SiteVersion =>
  ({ rev, kind: "build", createdAt: new Date().toISOString(), note: "", pages: PAGES, bytes: 1000, fromRev: null, warnings: [], source: "spec" }) as SiteVersion;
const site = (rev = 3, legacy = false): SiteState =>
  ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId: OWNER, rev, pages: PAGES, versions: [version(rev)], spec: spec(legacy), lastExport: null }) as unknown as SiteState;
const PLAN: SitePlan = {
  sections: [
    { key: "hero", type: "hero", name: "Hero", brief: "Big headline", refs: [{ itemId: "img-1", role: "background" }] },
    { key: "work", type: "gallery", name: "Selected work", brief: "", refs: [] },
  ],
  palette: null,
  fontItemIds: [],
  mode: "static",
};

type PickOpts = { rev?: number; page?: string; surface?: "canvas" | "panel"; canvasId?: string; frameId?: string; makeId?: string };
const pick = (where: SelectionWhere | null, o: PickOpts = {}) =>
  act(() =>
    setSiteSelection(
      { makeId: o.makeId ?? MAKE, rev: o.rev ?? 3, page: o.page ?? "index", stashId: "s1", tag: "h1", text: "Hero" },
      o.surface === "panel" ? { surface: "panel", canvasId: null, frameId: null } : { surface: "canvas", canvasId: o.canvasId ?? "c1", frameId: o.frameId ?? OWNER },
      where ?? undefined,
    ),
  );
const at = (section: string | null, shared: "header" | "footer" | null = null): SelectionWhere => ({ section, shared });
/** Lets query updates reach their observers (React Query notifies on a later tick). */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

/** The planner inside a scroll container (the inspector body in the app). */
function show(opts: { state?: SiteState; plan?: SitePlan; qc?: QueryClient; canvasPick?: boolean } = {}) {
  const qc = opts.qc ?? new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (!opts.qc) qc.setQueryData(planKey(MAKE), opts.plan ?? PLAN);
  qc.setQueryData(siteKey(MAKE), opts.state ?? site());
  const tree = (state: SiteState) => (
    <QueryClientProvider client={qc}>
      <div data-testid="scroll-box" style={{ overflowY: "auto" }}>
        <SitePlanner makeId={MAKE} state={state} busy={false} pendingEdits={0} canvasPick={opts.canvasPick} />
      </div>
    </QueryClientProvider>
  );
  const view = render(tree(opts.state ?? site()));
  return { qc, unmount: view.unmount, rerender: (state: SiteState = opts.state ?? site()) => view.rerender(tree(state)) };
}
const strip = () => screen.queryByTestId("site-plan-picked");
const name = () => screen.getByTestId("site-plan-picked-name").textContent;
const noRow = () => screen.queryByTestId("site-plan-picked-no-row");

/** Boxes for the reveal: the list's scroll box shows 0..300; rows sit at fixed places; everything else has no box. */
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

let intoView: ReturnType<typeof vi.fn>;
let winScroll: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  intoView = vi.fn();
  winScroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: intoView, configurable: true });
  vi.stubGlobal("scrollTo", winScroll);
});
afterEach(() => {
  cleanup();
  __resetFrameViews();
  setSiteSelection(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("resolver (pure)", () => {
  const entry = (where: SelectionWhere | undefined, o: PickOpts = {}) => {
    setSiteSelection(
      { makeId: o.makeId ?? MAKE, rev: o.rev ?? 3, page: o.page ?? "index", stashId: "s1", tag: "h1", text: "x" },
      o.surface === "panel" ? { surface: "panel", canvasId: null, frameId: null } : { surface: "canvas", canvasId: o.canvasId ?? "c1", frameId: o.frameId ?? OWNER },
      where,
    );
    return getSiteSelectionEntry();
  };
  const run = (e: ReturnType<typeof entry>, state: SiteState | null = site(), showing: string | null = "index") => sectionAtPick({ entry: e, state, showing });

  it("names a built section and the shared parts", () => {
    expect(run(entry(at("work")))).toMatchObject({ kind: "section", key: "work", name: "Selected work" });
    expect(run(entry(at(null, "header")))).toMatchObject({ kind: "shared", part: "header" });
    expect(run(entry(at(null, "footer")))).toMatchObject({ kind: "shared", part: "footer" });
  });

  it("fails closed: panel pick, other canvas, other frame (a page view), other make, rev, page, key, legacy site, no where, no state", () => {
    expect(run(entry(at("hero"), { surface: "panel" }))).toBeNull();
    expect(run(entry(at("hero"), { canvasId: "c2" }))).toBeNull();
    expect(run(entry(at("hero"), { frameId: "frame-page-view" }))).toBeNull();
    expect(run(entry(at("hero"), { makeId: `m_${"d".repeat(32)}` }))).toBeNull();
    expect(run(entry(at("hero"), { rev: 2 }))).toBeNull();
    expect(run(entry(at("hero")), site(), "about")).toBeNull();
    expect(run(entry(at("story")))).toBeNull(); // a section of another page
    expect(run(entry(at("nope")))).toBeNull();
    expect(run(entry(at("hero")), site(3, true))).toBeNull();
    expect(run(entry(undefined))).toBeNull();
    expect(run(entry(at("hero")), null)).toBeNull();
    expect(run(entry(at("hero")), site(), null)).toBeNull();
    expect(run(entry(at("hero")), site(0))).toBeNull();
    expect(run(null)).toBeNull();
  });
});

describe("the Picked strip", () => {
  it("a built section with a plan row: its name, nothing else; read-only (no button, no drop target)", async () => {
    show();
    expect(strip()).toBeNull();
    await pick(at("work"));
    expect(name()).toBe("Selected work");
    expect(noRow()).toBeNull();
    expect(strip()!.textContent).toBe("Picked:Selected work");
    expect(strip()!.querySelector("button, input, [data-item-drop]")).toBeNull();
    expect(strip()!.closest("[data-item-drop]")).toBeNull();
  });

  it("a built section with no plan row says it is not in the sections list yet (also a list with no rows)", async () => {
    show();
    await pick(at("loose"));
    expect(name()).toBe("Loose");
    expect(noRow()!.textContent).toBe("not in the sections list yet");
    cleanup();
    show({ plan: { ...PLAN, sections: [] } });
    await pick(at("hero"));
    expect(name()).toBe("Hero");
    expect(noRow()).not.toBeNull();
  });

  it("the shared header and footer", async () => {
    show();
    await pick(at(null, "header"));
    expect(name()).toBe("Shared header");
    await pick(at(null, "footer"));
    expect(name()).toBe("Shared footer");
    expect(noRow()).toBeNull();
  });

  it("no strip: panel pick, other frame, rev changed, page switched, legacy site, cleared pick", async () => {
    const { rerender } = show();
    await pick(at("hero"), { surface: "panel" });
    expect(strip()).toBeNull();
    await pick(at("hero"), { frameId: "frame-page-view" });
    expect(strip()).toBeNull();
    await pick(at("hero"));
    expect(strip()).not.toBeNull();
    rerender(site(4));
    expect(strip()).toBeNull();
    rerender(site(3));
    expect(strip()).not.toBeNull();
    act(() => setFramePage(OWNER, "about"));
    expect(strip()).toBeNull();
    act(() => setFramePage(OWNER, "index"));
    expect(strip()).not.toBeNull();
    rerender(site(3, true));
    expect(strip()).toBeNull();
    rerender(site(3));
    act(() => setSiteSelection(null));
    expect(strip()).toBeNull();
  });

  it("updates when the picked section's row is added or deleted, without moving anything", async () => {
    const { qc } = show();
    await pick(at("loose"));
    const { scrollTo } = boxes({ hero: 0, work: 120, loose: 500 });
    expect(noRow()).not.toBeNull();
    act(() => qc.setQueryData(planKey(MAKE), { ...PLAN, sections: [...PLAN.sections, { key: "loose", type: "text", name: "Loose", brief: "", refs: [] }] }));
    await settle();
    expect(noRow()).toBeNull();
    act(() => qc.setQueryData(planKey(MAKE), PLAN));
    await settle();
    expect(noRow()).not.toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

describe("the row of a new pick comes into view", () => {
  it("scrolls only the list's own box, below the strip, flashes the row, keeps focus, never the page", async () => {
    show();
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    const before = document.activeElement;
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await pick(at("work"));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    // The row's bottom (600) to 8 px above the box's bottom (300), the nearest edge.
    expect(scrollTo.mock.calls[0]![0]).toMatchObject({ top: 308 });
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBe("true");
    expect(screen.getByTestId("site-plan-section-hero").dataset.flash).toBeUndefined();
    expect(document.activeElement).toBe(before);
    expect(focus).not.toHaveBeenCalled();
    expect(intoView).not.toHaveBeenCalled();
    expect(winScroll).not.toHaveBeenCalled();
  });

  it("a row already in view only flashes; the flash ends after a moment", async () => {
    vi.useFakeTimers();
    show();
    const { scrollTo } = boxes({ hero: 100, work: 500 });
    await pick(at("hero"));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(screen.getByTestId("site-plan-section-hero").dataset.flash).toBe("true");
    act(() => void vi.advanceTimersByTime(1700));
    expect(screen.getByTestId("site-plan-section-hero").dataset.flash).toBeUndefined();
  });

  it("once per pick: a plan save, a poll or a redraw does not reveal again; a new pick does", async () => {
    const { qc, rerender } = show();
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    await pick(at("work"));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    act(() => qc.setQueryData(planKey(MAKE), { ...PLAN, sections: PLAN.sections.map((s) => (s.key === "work" ? { ...s, brief: "saved" } : s)) }));
    await settle();
    rerender();
    act(() => qc.setQueryData(siteKey(MAKE), site()));
    rerender(site());
    await settle();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    await pick(at("work")); // another element in the same section is a new pick
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  it("a pick made with the list closed is revealed once when the list mounts; mounting again does not repeat it", async () => {
    await pick(at("work"));
    const scrollTo = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: scrollTo, configurable: true });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const r = (top: number, h: number) => ({ top, bottom: top + h, left: 0, right: 300, width: h ? 300 : 0, height: h, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
      if (this.dataset.testid === "scroll-box") return r(0, 300);
      return this.getAttribute("data-item-drop") === "work" ? r(500, 100) : r(0, 0);
    });
    const first = show();
    await settle();
    expect(name()).toBe("Selected work");
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBe("true");
    first.unmount();
    show();
    await settle();
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBeUndefined();
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
  });

  it("while a planner field has focus only the strip changes: no scroll, no flash, focus stays", async () => {
    show();
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    const input = screen.getByTestId("site-plan-name-hero") as HTMLInputElement;
    input.focus();
    await pick(at("work"));
    expect(name()).toBe("Selected work");
    expect(scrollTo).not.toHaveBeenCalled();
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBeUndefined();
    expect(document.activeElement).toBe(input);
  });

  it("a row with no box (the closed narrow sheet) waits: it is revealed once when the list gets a box", async () => {
    const seen: (() => void)[] = [];
    vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { seen.push(cb); } observe() {} disconnect() {} });
    show();
    const { scrollTo } = boxes({});
    await pick(at("work"));
    expect(scrollTo).not.toHaveBeenCalled();
    expect(name()).toBe("Selected work");
    vi.restoreAllMocks();
    const open = boxes({ hero: 0, work: 500 });
    // seen[0] watches the list itself.
    act(() => seen[0]!());
    expect(open.scrollTo).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("site-plan-section-work").dataset.flash).toBe("true");
    act(() => seen[0]!());
    expect(open.scrollTo).toHaveBeenCalledTimes(1);
  });

  it("for a moment after a reveal, a layout change of the scroll content brings the row into view again; then it stops", async () => {
    vi.useFakeTimers();
    const seen: { cb: () => void; off: boolean }[] = [];
    vi.stubGlobal("ResizeObserver", class { me: { cb: () => void; off: boolean }; constructor(cb: () => void) { seen.push((this.me = { cb, off: false })); } observe() {} disconnect() { this.me.off = true; } });
    show();
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    await act(async () => void setSiteSelection({ makeId: MAKE, rev: 3, page: "index", stashId: "s1", tag: "h1", text: "x" }, { surface: "canvas", canvasId: "c1", frameId: OWNER }, at("work")));
    expect(scrollTo).toHaveBeenCalledTimes(1);
    const watch = seen.at(-1)!;
    act(() => watch.cb());
    expect(scrollTo).toHaveBeenCalledTimes(2);
    act(() => void vi.advanceTimersByTime(1600));
    expect(watch.off).toBe(true);
  });

  it("a section with no row, and a shared part: the strip itself comes into view, nothing flashes", async () => {
    show();
    const { scrollTo } = boxes({ hero: 700, work: 800, __strip: 640 });
    await pick(at("loose"));
    expect(noRow()).not.toBeNull();
    // The strip's bottom (674) to 8 px above the box's bottom (300).
    expect(scrollTo.mock.calls[0]![0]).toMatchObject({ top: 382 });
    await pick(at(null, "footer"));
    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll("[data-flash]").length).toBe(0);
  });
});

describe("where the strip does not show", () => {
  it("the workspace page (canvasPick false): no strip, no reveal", async () => {
    show({ canvasPick: false });
    const { scrollTo } = boxes({ hero: 0, work: 500 });
    await pick(at("work"));
    expect(strip()).toBeNull();
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("a make that answers a definitive refusal names no pick, though its old state stays in the cache", async () => {
    const { qc } = show();
    await pick(at("work"));
    expect(name()).toBe("Selected work");
    vi.spyOn(siteApi, "state").mockRejectedValue(new SiteApiError(404, "no such make"));
    await act(async () => void (await qc.refetchQueries({ queryKey: siteKey(MAKE) })));
    await settle();
    expect(qc.getQueryData(siteKey(MAKE))).toBeTruthy();
    expect(strip()).toBeNull();
  });

  it("the name keeps its own line: the no-row words sit under it, not beside it", async () => {
    show();
    await pick(at("loose"));
    const line = screen.getByTestId("site-plan-picked-name").parentElement!;
    expect(line.contains(noRow())).toBe(false);
    expect(strip()!.className).toContain("flex-col");
  });
});

describe("one plan observer", () => {
  it("a pick or re-pick, even after the plan went stale, never fetches the plan while the planner is mounted", async () => {
    // The real usePlan staleTime (60 s): the query client sets none.
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const get = vi.spyOn(siteApi, "plan").mockResolvedValue(PLAN);
    const clock = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(clock);
    qc.setQueryData(planKey(MAKE), PLAN);
    show({ qc });
    await settle();
    expect(get).toHaveBeenCalledTimes(0);
    await pick(at("hero"));
    await settle();
    now.mockReturnValue(clock + 61_000);
    await pick(at("work"));
    await settle();
    await pick(at("work"));
    await settle();
    expect(name()).toBe("Selected work");
    expect(get).toHaveBeenCalledTimes(0);
    // Control: the clock really made the plan stale; a second observer (the removed card's design) fetches it.
    function Second() {
      usePlan(MAKE);
      return null;
    }
    render(<QueryClientProvider client={qc}><Second /></QueryClientProvider>);
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
  });
});
