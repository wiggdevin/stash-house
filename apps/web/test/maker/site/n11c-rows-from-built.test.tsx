/**
 * N11c: rows for built sections in the sections list. A built site whose keyed sections of page "index" have no row
 * shows one line with one button; one click is one plan PUT (rows, plus the built style the plan lacks). Nothing is
 * written on mount, poll or pick. Every row has a type select. "Build from plan" on a built site asks first.
 */
import type { SitePlan, SiteState, SiteVersion } from "@stash/schema";
import { SITE_SECTIONS_MAX, SITE_SPEC_KEPT_WARNINGS, SitePlanSchema, SiteStateSchema } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetFrameViews } from "@/maker/site/frame-view";
import { BUILT_PALETTE_TITLE } from "@/maker/site/plan";
import { setSiteSelection, type SelectionWhere } from "@/maker/site/selection-store";
import { SiteEditor } from "@/maker/site/SiteEditor";
import { SitePlanner } from "@/maker/site/SitePlanner";
import { planKey } from "@/maker/site/usePlan";
import { siteKey } from "@/maker/site/useSite";

const chat = vi.hoisted(() => ({
  session: { key: "canvas:c1", scope: { type: "canvas", canvasId: "c1" }, turns: [] as unknown[], busy: false, conversationId: null, allowGeneration: false, model: "claude-opus-5-5" },
  sendChat: vi.fn(),
}));
vi.mock("@/agent-ui/store", () => ({ useChatSession: () => chat.session, getSession: () => chat.session, sendChat: chat.sendChat }));
vi.mock("@/maker/brand/data", async (orig) => ({
  ...(await orig<typeof import("@/maker/brand/data")>()),
  useItemTitles: (ids: readonly string[]) => new Map(ids.map((id) => [id, `Title ${id}`])),
}));

const MAKE = `m_${"e".repeat(32)}`;
const OWNER = "frame-owner";
const PAGES = [{ path: "index", title: "Home", file: "index.html" }];
const SIX: [string, string][] = [["hero", "Hero"], ["gallery", "Work"], ["about", "About"], ["services", "Services"], ["quote", "Quote"], ["contact", "Contact"]];
const spec = (sections = SIX) => ({
  title: "Room",
  lang: "en",
  palette: ["#111111", "#EEEEEE"],
  fontItemIds: ["font-a"],
  mode: "scroll",
  header: { html: "<nav>Room</nav>" },
  footer: { html: "<p>Bye</p>" },
  pages: [{ path: "index", title: "Home", sections: sections.map(([key, name]) => ({ key, name, html: `<section>${name}</section>` })) }],
});
const version = (rev: number): SiteVersion => ({ rev, kind: "build", createdAt: new Date().toISOString(), note: "", pages: PAGES, bytes: 10, fromRev: null, warnings: [], source: "spec" }) as SiteVersion;
const site = (rev = 3, sections = SIX): SiteState =>
  ({ makeId: MAKE, title: "Room", canvasId: "c1", frameId: OWNER, rev, pages: rev ? PAGES : [], versions: rev ? [version(rev)] : [], spec: rev ? spec(sections) : null, lastExport: null }) as unknown as SiteState;
const EMPTY: SitePlan = { sections: [], palette: null, fontItemIds: [], mode: "static" };

let stored: SitePlan;
const puts: SitePlan[] = [];
let gets = 0;
let holdGets = false;
beforeEach(() => {
  stored = EMPTY;
  puts.length = 0;
  gets = 0;
  holdGets = false;
  chat.session.busy = false;
  chat.session.turns = [];
  chat.sendChat.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/site/plan")) {
        if (init?.method === "PUT") {
          stored = SitePlanSchema.parse(JSON.parse(String(init.body))); // the route's own check
          puts.push(stored);
        } else {
          gets++;
          if (holdGets) return new Promise<Response>(() => {});
        }
        return json({ plan: stored });
      }
      if (url.endsWith("/site")) return json(site());
      if (url.startsWith("/api/fonts")) return json({ fonts: [] });
      return new Response("{}", { status: 404 });
    }),
  );
});
afterEach(() => {
  cleanup();
  __resetFrameViews();
  setSiteSelection(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function show(opts: { state?: SiteState; plan?: SitePlan | null; busy?: boolean; canvasPick?: boolean; pending?: number | null } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (opts.plan !== null) qc.setQueryData(planKey(MAKE), (stored = opts.plan ?? EMPTY));
  qc.setQueryData(siteKey(MAKE), opts.state ?? site());
  const tree = (state: SiteState, busy = opts.busy ?? false, pending: number | null = opts.pending === undefined ? 0 : opts.pending) => (
    <QueryClientProvider client={qc}>
      <div data-testid="scroll-box" style={{ overflowY: "auto" }}>
        <SitePlanner makeId={MAKE} state={state} busy={busy} pendingEdits={pending} canvasPick={opts.canvasPick} />
      </div>
    </QueryClientProvider>
  );
  const view = render(tree(opts.state ?? site()));
  return { qc, rerender: (state: SiteState = opts.state ?? site(), busy?: boolean, pending?: number | null) => view.rerender(tree(state, busy, pending)) };
}
const line = () => screen.queryByTestId("site-plan-adopt");
const add = () => screen.getByTestId("site-plan-adopt-add") as HTMLButtonElement;
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const pick = (section: string) =>
  act(() =>
    setSiteSelection(
      { makeId: MAKE, rev: 3, page: "index", stashId: "s1", tag: "h2", text: section },
      { surface: "canvas", canvasId: "c1", frameId: OWNER },
      { section, shared: null } satisfies SelectionWhere,
    ),
  );

describe("the line", () => {
  it("counts the built sections without a row, in both variants", async () => {
    show();
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("6 built sections are not in this list.");
    expect(add().textContent).toBe("Add them");
    expect(add().disabled).toBe(false);
    expect(screen.queryByTestId("site-plan-empty")).toBeNull(); // the line takes the empty list's place
    cleanup();
    show({ canvasPick: false }); // the workspace page
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("6 built sections are not in this list.");
  });

  it("singular wording for one; gone when none is missing, at rev 0, and with no spec", async () => {
    show({ plan: { ...EMPTY, sections: SIX.slice(1).map(([key, name]) => ({ key, type: "text", name, brief: "", refs: [] })) } });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("1 built section is not in this list.");
    expect(add().textContent).toBe("Add it");
    cleanup();
    show({ plan: { ...EMPTY, sections: SIX.map(([key, name]) => ({ key, type: "text", name, brief: "", refs: [] })) } });
    expect(line()).toBeNull();
    cleanup();
    show({ state: site(0) });
    expect(line()).toBeNull();
  });

  it("says how many are left out when the list is nearly full, and disables the button when it is full", async () => {
    const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `text-${i + 2}`, type: "text" as const, name: `T${i}`, brief: "", refs: [] }));
    show({ plan: { ...EMPTY, sections: rows(SITE_SECTIONS_MAX - 2) } });
    expect(screen.getByTestId("site-plan-adopt-left").textContent).toBe(`Only 2 fit (at most ${SITE_SECTIONS_MAX} sections); 4 will be left out.`);
    fireEvent.click(add());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.slice(-2).map((s) => s.key)).toEqual(["hero", "gallery"]);
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toContain("4 built sections are not in this list.");
    expect(screen.getByTestId("site-plan-adopt-left").textContent).toBe(`The list is full (at most ${SITE_SECTIONS_MAX} sections).`);
    expect(add().disabled).toBe(true);
  });
});

describe("Add them", () => {
  it("one click is one PUT with the rows and the built style; the line goes; the rows show in built order", async () => {
    show();
    fireEvent.click(add());
    await waitFor(() => expect(puts).toHaveLength(1));
    await settle();
    expect(puts).toHaveLength(1);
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
    expect(line()).toBeNull();
    const shown = [...screen.getByTestId("site-plan-sections").querySelectorAll("[data-item-drop]")].map((el) => el.getAttribute("data-item-drop"));
    expect(shown).toEqual(["hero", "gallery", "about", "services", "quote", "contact"]);
    expect(screen.getByTestId("site-plan-palette-current").textContent).toContain(BUILT_PALETTE_TITLE);
  });

  it("appends after existing rows and never changes them or the user's style", async () => {
    const old = [
      { key: "contact", type: "cta" as const, name: "Write to us", brief: "Short", refs: [{ itemId: "img-1", role: "background" as const }] },
      { key: "hero", type: "hero" as const, name: "Top", brief: "", refs: [] },
    ];
    const palette = { itemId: "pal-1", title: "Sand", hexes: ["#123456"] };
    show({ plan: { sections: old, palette, fontItemIds: [], mode: "static" } });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("4 built sections are not in this list.");
    fireEvent.click(add());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.slice(0, 2)).toEqual(old);
    expect(puts[0]!.sections.slice(2).map((s) => s.key)).toEqual(["gallery", "about", "services", "quote"]);
    expect(puts[0]!.palette).toEqual(palette);
    expect(puts[0]!.fontItemIds).toEqual(["font-a"]);
    expect(puts[0]!.mode).toBe("static");
  });

  it("writes nothing on mount, on a poll or on a pick", async () => {
    const { qc, rerender } = show();
    await settle();
    rerender(site());
    act(() => void qc.invalidateQueries({ queryKey: planKey(MAKE) }));
    await waitFor(() => expect(gets).toBeGreaterThan(0));
    await settle();
    await pick("about");
    await settle();
    expect(puts).toHaveLength(0);
    expect(line()).not.toBeNull();
  });

  it("is disabled while a run is in progress, while the chat answers, and while the plan loads", async () => {
    const { rerender, qc } = show({ busy: true });
    expect(add().disabled).toBe(true);
    rerender(site(), false);
    expect(add().disabled).toBe(false);
    chat.session.busy = true;
    rerender(site(), false);
    expect(add().disabled).toBe(true);
    chat.session.busy = false;
    rerender(site(), false);
    expect(add().disabled).toBe(false);
    holdGets = true;
    act(() => void qc.invalidateQueries({ queryKey: planKey(MAKE) }));
    await waitFor(() => expect(add().disabled).toBe(true));
    fireEvent.click(add());
    expect(puts).toHaveLength(0);
    cleanup();
    show({ plan: null }); // first load: the list shows its loading state, no line
    expect(screen.getByTestId("site-plan-loading")).not.toBeNull();
    expect(line()).toBeNull();
  });
});

describe("the type select", () => {
  it("has the add control's options; a change saves the type only; disabled while locked", async () => {
    const { rerender } = show({ plan: { ...EMPTY, sections: [{ key: "intro", type: "text", name: "Intro", brief: "b", refs: [] }] } });
    const select = screen.getByTestId("site-plan-type-intro") as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(["Hero", "Features", "Gallery / work", "Text", "Testimonial / quote", "Call to action", "Footer"]);
    expect(select.value).toBe("text");
    fireEvent.change(select, { target: { value: "quote" } });
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections).toEqual([{ key: "intro", type: "quote", name: "Intro", brief: "b", refs: [] }]);
    rerender(site(), true);
    expect((screen.getByTestId("site-plan-type-intro") as HTMLSelectElement).disabled).toBe(true);
  });
});

describe("Build from plan", () => {
  const ROW = { ...EMPTY, sections: [{ key: "hero", type: "hero" as const, name: "Hero", brief: "", refs: [] }] };
  it("on a built site asks first: Cancel sends nothing, Rebuild site sends once", async () => {
    show({ plan: ROW });
    fireEvent.click(screen.getByTestId("site-plan-build"));
    const confirm = screen.getByTestId("site-plan-build-confirm");
    expect(screen.getByTestId("site-plan-build-confirm-text").textContent).toBe(
      "The site is rebuilt as one page from this list. Sections not in the list, other pages and a shared header or footer are not kept.",
    );
    expect(confirm.getAttribute("role")).toBe("group");
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-build-confirm-cancel"));
    expect(chat.sendChat).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("site-plan-build-confirm-cancel"));
    expect(screen.queryByTestId("site-plan-build-confirm")).toBeNull();
    expect(chat.sendChat).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("site-plan-build"));
    fireEvent.keyDown(screen.getByTestId("site-plan-build-confirm-go"), { key: "Escape" });
    expect(screen.queryByTestId("site-plan-build-confirm")).toBeNull();
    fireEvent.click(screen.getByTestId("site-plan-build"));
    fireEvent.click(screen.getByTestId("site-plan-build-confirm-go"));
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
    expect(String(chat.sendChat.mock.calls[0]![1])).toContain("from my site plan");
  });

  it("the first build of an empty site keeps its single click", async () => {
    show({ state: site(0), plan: ROW });
    fireEvent.click(screen.getByTestId("site-plan-build"));
    expect(screen.queryByTestId("site-plan-build-confirm")).toBeNull();
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
  });
});

describe("N11b after Add them", () => {
  it("the strip loses its no-row line without a new pick; a new pick flashes the new row", async () => {
    show();
    await pick("about");
    expect(screen.getByTestId("site-plan-picked-name").textContent).toBe("About");
    expect(screen.getByTestId("site-plan-picked-no-row")).not.toBeNull();
    fireEvent.click(add());
    await waitFor(() => expect(screen.queryByTestId("site-plan-picked-no-row")).toBeNull());
    expect(screen.getByTestId("site-plan-picked-name").textContent).toBe("About");
    // Add put focus on the first new row's name; a pick moves nothing while a list field has focus. A canvas click
    // takes focus out of the list first.
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-name-hero"));
    act(() => (document.activeElement as HTMLElement).blur());
    const box = screen.getByTestId("scroll-box");
    const scrollTo = vi.fn();
    Object.defineProperty(box, "scrollTo", { value: scrollTo, configurable: true });
    const r = (top: number, h: number) => ({ top, bottom: top + h, left: 0, right: 300, width: 300, height: h, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === box) return r(0, 300);
      return this.getAttribute("data-item-drop") === "about" ? r(500, 100) : r(0, 0);
    });
    await pick("about");
    expect(screen.getByTestId("site-plan-section-about").dataset.flash).toBe("true");
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });
});

const ROW1: SitePlan = { ...EMPTY, sections: [{ key: "hero", type: "hero", name: "Hero", brief: "", refs: [] }] };
const build = () => screen.getByTestId("site-plan-build") as HTMLButtonElement;
const go = () => screen.getByTestId("site-plan-build-confirm-go") as HTMLButtonElement;
const confirmShown = () => screen.queryByTestId("site-plan-build-confirm");
function editor(variant: "panel" | "page", state: SiteState) {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(planKey(MAKE), (stored = ROW1));
  qc.setQueryData(siteKey(MAKE), state);
  render(<QueryClientProvider client={qc}><SiteEditor makeId={MAKE} variant={variant} /></QueryClientProvider>);
  return qc;
}

describe("the whole-site confirm is bound to its make and rev (review BLOCK 1)", () => {
  it("a newer rev closes an open confirm; the next press asks again for the new rev", async () => {
    const { qc, rerender } = show({ plan: ROW1, state: site(3) });
    fireEvent.click(build());
    expect(confirmShown()).not.toBeNull();
    const next = site(4, [["new", "New"]]);
    act(() => void qc.setQueryData(siteKey(MAKE), next));
    rerender(next);
    expect(confirmShown()).toBeNull();
    fireEvent.click(build());
    expect(confirmShown()).not.toBeNull();
    expect(chat.sendChat).not.toHaveBeenCalled();
  });

  it("Rebuild site pressed after the cache moved but before the render sends nothing and asks again", async () => {
    const { qc } = show({ plan: ROW1, state: site(3) });
    fireEvent.click(build());
    act(() => {
      qc.setQueryData(siteKey(MAKE), site(4));
      fireEvent.click(go());
    });
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();
  });

  it("a targeted edit closes it, and it never comes back armed when the count returns to zero", async () => {
    const { rerender } = show({ plan: ROW1 });
    fireEvent.click(build());
    rerender(site(3), false, 1);
    expect(confirmShown()).toBeNull();
    expect(screen.getByTestId("site-plan-targeted")).not.toBeNull();
    rerender(site(3), false, null);
    expect(confirmShown()).toBeNull();
    rerender(site(3), false, 0);
    expect(confirmShown()).toBeNull();
    expect(build()).not.toBeNull();
    expect(chat.sendChat).not.toHaveBeenCalled();
  });

  it("a rev-0 click after the cache already holds a built rev sends no full build", async () => {
    const { qc, rerender } = show({ plan: ROW1, state: site(0) });
    act(() => {
      qc.setQueryData(siteKey(MAKE), site(1));
      fireEvent.click(build());
    });
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();
    rerender(site(1));
    expect(confirmShown()).not.toBeNull(); // asked again for rev 1
  });

  it("the handler rechecks eligibility: no send while the chat answers", async () => {
    show({ plan: ROW1 });
    fireEvent.click(build());
    chat.session.busy = true;
    fireEvent.click(go());
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();
  });

  it("Cancel and Escape return focus to Build from plan", async () => {
    show({ plan: ROW1 });
    fireEvent.click(build());
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-build-confirm-cancel"));
    fireEvent.click(screen.getByTestId("site-plan-build-confirm-cancel"));
    await waitFor(() => expect(document.activeElement).toBe(build()));
    fireEvent.click(build());
    fireEvent.keyDown(go(), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(build()));
  });

  it("real SiteEditor panel: a rev change closes the confirm and nothing is sent", async () => {
    const qc = editor("panel", site(3));
    fireEvent.click(await screen.findByTestId("site-plan-build"));
    expect(confirmShown()).not.toBeNull();
    act(() => void qc.setQueryData(siteKey(MAKE), site(4, [["new", "New"]])));
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 4"));
    expect(confirmShown()).toBeNull();
    expect(chat.sendChat).not.toHaveBeenCalled();
    fireEvent.click(build());
    fireEvent.click(go());
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1)); // confirmed for the shown rev: one send
  });

  it("real SiteEditor page: a first-build click after the cache moved to a built rev sends nothing and asks again", async () => {
    const qc = editor("page", site(0));
    const button = await screen.findByTestId("site-plan-build");
    act(() => {
      qc.setQueryData(siteKey(MAKE), site(1));
      fireEvent.click(button);
    });
    await settle();
    expect(chat.sendChat).not.toHaveBeenCalled();
    // SiteEditor mounted the built planner; the question is there for rev 1, not armed for anything else.
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 1"));
    expect(confirmShown()).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("site-plan-build-confirm-cancel"));
    fireEvent.click(go());
    await waitFor(() => expect(chat.sendChat).toHaveBeenCalledTimes(1));
    expect(String(chat.sendChat.mock.calls[0]![1])).toContain("from my site plan");
  });

  it("the kept question is used once: a later mount at the same rev does not show it", async () => {
    const qc = editor("page", site(0));
    const button = await screen.findByTestId("site-plan-build");
    act(() => {
      qc.setQueryData(siteKey(MAKE), site(1));
      fireEvent.click(button);
    });
    await waitFor(() => expect(confirmShown()).not.toBeNull());
    cleanup();
    editor("page", site(1));
    await screen.findByTestId("site-plan-build");
    expect(confirmShown()).toBeNull();
  });
});

describe("Add them on a rev that moved (review WARN 1)", () => {
  it("a press after the cache moved but before the render writes nothing", async () => {
    const { qc } = show({ state: site(3, [["old", "Old"]]) });
    act(() => {
      qc.setQueryData(siteKey(MAKE), site(4, [["new", "New"]]));
      fireEvent.click(add());
    });
    await settle();
    expect(puts).toHaveLength(0);
  });
});

describe("only a spec known to describe the pages is offered (review BLOCK 2)", () => {
  const restore = (warnings: string[]) =>
    SiteStateSchema.parse({
      ...site(4, [["current-spec-only", "Other build"]]),
      versions: [{ ...version(4), kind: "restore", fromRev: 1, warnings }, version(3), version(1)],
    });
  it("a kept-spec restore shows no line and cannot PUT", async () => {
    show({ state: restore([SITE_SPEC_KEPT_WARNINGS[0]!]) });
    expect(line()).toBeNull();
    expect(screen.queryByTestId("site-plan-adopt-add")).toBeNull();
    expect(screen.getByTestId("site-plan-adopt-status").textContent).toBe("");
    await settle();
    expect(puts).toHaveLength(0);
  });
  it("a new site version reads the plan again: the count and the write use the fresh plan", async () => {
    const OLD: SitePlan = { ...EMPTY, sections: SIX.slice(0, 4).map(([key, name]) => ({ key: key!, type: "text", name: `Old ${name}`, brief: "", refs: [] })) };
    const view = show({ plan: OLD });
    expect(line()!.textContent).toContain("2 built sections");
    stored = EMPTY; // another tab emptied the plan, then the site was rebuilt
    act(() => void view.qc.setQueryData(siteKey(MAKE), site(4)));
    view.rerender(site(4));
    await waitFor(() => expect(line()!.textContent).toContain("6 built sections"));
    fireEvent.click(add());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.map((s) => s.key)).toEqual(SIX.map(([key]) => key));
    expect(puts[0]!.sections.some((s) => s.name.startsWith("Old "))).toBe(false);
  });

  it("an ordinary restore of a build shows the line", async () => {
    show({ state: restore([]) });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("1 built section is not in this list.");
    fireEvent.click(add());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.map((s) => s.key)).toEqual(["current-spec-only"]);
  });
  it("a valid spec with keyed and unkeyed sections offers the keyed ones", async () => {
    const mixed = site(3);
    const sections = [{ key: "hero", name: "Hero", html: "<section>Hero</section>" }, { name: "Legacy", html: "<section>Legacy</section>" }, { key: "about", name: "About", html: "<section>About</section>" }];
    const state = { ...mixed, spec: { ...mixed.spec!, pages: [{ path: "index", title: "Home", sections }] } } as SiteState;
    show({ state });
    expect(screen.getByTestId("site-plan-adopt-text").textContent).toBe("2 built sections are not in this list.");
    fireEvent.click(add());
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.sections.map((s) => s.key)).toEqual(["hero", "about"]);
  });
});

describe("the line for screen readers and the keyboard (review WARN 3)", () => {
  it("the count sits in a polite status region; the button is described by it", () => {
    show();
    const status = screen.getByTestId("site-plan-adopt-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
    const text = screen.getByTestId("site-plan-adopt-text");
    expect(status.contains(text)).toBe(true);
    expect(add().getAttribute("aria-describedby")).toBe(text.id);
  });
  it("after a keyboard press on Add, focus lands on the first added row's name", async () => {
    show({ plan: { ...EMPTY, sections: [{ key: "hero", type: "hero", name: "Top", brief: "", refs: [] }] } });
    const button = add();
    button.focus();
    fireEvent.keyDown(button, { key: "Enter" });
    fireEvent.click(button);
    await waitFor(() => expect(line()).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("site-plan-name-gallery")));
  });
  it("focus never moves on a poll or a pick", async () => {
    const { qc, rerender } = show();
    const before = document.activeElement;
    rerender(site());
    act(() => void qc.invalidateQueries({ queryKey: planKey(MAKE) }));
    await settle();
    await pick("about");
    await settle();
    expect(document.activeElement).toBe(before);
  });
});
