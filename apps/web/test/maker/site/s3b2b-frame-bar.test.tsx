/**
 * S3b-2b decision 10, done check 20: the frame bar's structure actions. A canvas pick inside a builder-keyed section
 * offers Remove section, Move up and Move down; any qualifying pick offers Remove element. Each sends one /site/change
 * batch pinned to the rev the person acted on. Removes ask once; a stale confirmation sends nothing. Locked frames,
 * page views, panel picks and other frames' picks get no actions. The wide bar has one trigger and a menu; the folded
 * bar puts the same actions in the Site menu, and the trigger counts in the fold with or without a pick.
 */
import { addShape, createCanvasDoc, createFrame, listFrames } from "@stash/doc";
import type { FrameNode, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { AgentCapabilityProvider, type AgentCapabilities } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import * as toast from "@/library/Toast";
import { __resetFrameViews, setFramePage } from "@/maker/site/frame-view";
import { __resetInteract } from "@/maker/site/interact";
import { REFRESHING, siteController } from "@/maker/site/controller";
import { Overlay } from "@/maker/site/overlay";
import { tagLabel } from "@/maker/site/outline";
import { STALE_SELECTION } from "@/maker/site/recheck";
import { getSiteSelectionEntry, setSiteSelection, type SelectionWhere } from "@/maker/site/selection-store";
import { __resetFrameStarts } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";

const MAKE = `m_${"b".repeat(32)}`;
const U = "local-user" as const;
const PAGES = [
  { path: "index", title: "Home", file: "index.html" },
  { path: "about", title: "About", file: "about.html" },
];
const sec = (key: string, name: string) => ({ key, name, html: `<section><p>${name}</p></section>` });
const SPEC = {
  title: "Drop",
  lang: "en",
  palette: [],
  fontItemIds: [],
  mode: "static",
  footer: { html: `<p><a href="contact">Contact us</a></p>` },
  pages: [
    { path: "index", title: "Home", sections: [sec("hero", "Hero"), sec("work", "Work"), sec("quote", "Quote")] },
    { path: "about", title: "About", sections: [sec("story", "Story")] },
  ],
};
const version = (rev: number, note = ""): SiteVersion =>
  ({ rev, kind: rev === 1 ? "build" : "edit", createdAt: new Date().toISOString(), note, pages: PAGES, bytes: 1000, fromRev: null, warnings: [], source: null }) as SiteVersion;

type Call = { url: string; method: string; body: unknown };

/**
 * The read projection the stub answers for `?view=read` (fix batch WARN 3), what the writer lists per fragment: the
 * generated wrapper sw5 and the repaired node s12 are never listed; sr6 is an authored root listed for its text only.
 */
const rd = (stashId: string, tag: string, text: string | null, removable?: false) => ({ stashId, tag, text, href: null, alt: null, ...(removable === false ? { removable } : {}) });
const READ_FRAGMENTS = [
  { page: "index", part: "section", key: "hero", name: "Hero", elements: [rd("s1", "p", "Hero")] },
  { page: "index", part: "section", key: "work", name: "Work", elements: [rd("sr6", "section", "Work root", false), rd("s9", "p", "Selected work"), rd("s10", "p", "More work")] },
  { page: "index", part: "section", key: "quote", name: "Quote", elements: [rd("s11", "p", "Quote")] },
  { page: "index", part: "footer", key: null, name: null, elements: [rd("sf7", "a", "Contact us")] },
  { page: "about", part: "section", key: "story", name: "Story", elements: [rd("s20", "p", "Story")] },
  { page: "about", part: "footer", key: null, name: null, elements: [rd("sf8", "a", "Contact us")] },
];
/** The rev the stubbed server is at: a read answers it; an accepted change moves it. */
let serverRev = 3;
type ReadAnswer = (url: URL) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const projection = (url: URL): Response => {
  const page = url.searchParams.get("page");
  const section = url.searchParams.get("section");
  const fragments = READ_FRAGMENTS.filter((f) => (!page || f.page === page) && (!section || (section.startsWith("@") ? f.part === section.slice(1) : f.key === section)));
  if (!fragments.length) return json({ error: `no section "${section}" on page "${page}"` }, 400);
  return json({ makeId: MAKE, rev: serverRev, title: "Drop", pages: PAGES.map((p) => ({ path: p.path, title: p.title, sections: [] })), fragments });
};

function canvas({ locked = false } = {}) {
  const doc = createCanvasDoc();
  const ownerId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, U);
  const otherId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Other", x: 4000, y: 0, makeId: null }, U);
  const viewId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: 3000, makeId: MAKE, sitePage: "about" }, U);
  if (locked) lock(doc, ownerId);
  const state = (rev = 3, extra: Partial<SiteState> = {}): SiteState =>
    ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId: ownerId, rev, pages: PAGES, versions: [version(rev)], spec: SPEC, lastExport: null, ...extra }) as unknown as SiteState;
  return { doc, ownerId, otherId, viewId, state, frames: () => listFrames(doc) as FrameNode[] };
}
const lock = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)!.set("locked", true);
type Canvas = ReturnType<typeof canvas>;

/**
 * fetch: /site/change answers with `change` (default: the next rev); the read projection answers with `read` (default:
 * READ_FRAGMENTS at the server's rev); everything else hangs (the seeded state stays).
 */
function stubFetch(change: (c: Call) => Promise<Response> | Response = (c) => ok((c.body as { expectRev: number }).expectRev + 1), read: ReadAnswer = projection) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      if (call.method === "POST" && call.url.endsWith("/site/change")) return change(call);
      const u = new URL(call.url, "http://127.0.0.1");
      if (call.method === "GET" && u.searchParams.get("view") === "read") return read(u);
      return new Promise<Response>(() => {});
    }),
  );
  return calls;
}
const reads = (calls: Call[]) => calls.filter((c) => c.method === "GET" && c.url.includes("view=read"));
/** Lets fetches and query updates settle (a read that answers, or one that never does). */
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
let current: Canvas | null = null;
const ok = (rev: number) => {
  serverRev = rev;
  return new Response(JSON.stringify({ state: current!.state(rev), version: version(rev, "Changed the site") }), { status: 200, headers: { "content-type": "application/json" } });
};
const changes = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.endsWith(`/api/makes/${MAKE}/site/change`));

function show(c: Canvas, opts: { zoom?: number; seed?: SiteState; caps?: AgentCapabilities; selected?: string[] } = {}) {
  current = c;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  qc.setQueryData(siteKey(MAKE), opts.seed ?? c.state());
  const tree = (): ReactNode => {
    const body = (
      <QueryClientProvider client={qc}>
        {c.frames().map((f) => (
          <div key={f.id} data-testid={`maker-frame-${f.id}`} role="group" tabIndex={-1} />
        ))}
        <Overlay
          canvasId="c1"
          doc={c.doc}
          frames={c.frames()}
          childrenOf={new Map()}
          selected={new Set(opts.selected ?? [c.ownerId])}
          zoom={opts.zoom ?? 0.5}
          view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }}
        />
      </QueryClientProvider>
    );
    return opts.caps ? <AgentCapabilityProvider capabilities={opts.caps}>{body}</AgentCapabilityProvider> : body;
  };
  const view = render(tree());
  return { qc, rerender: () => view.rerender(tree()) };
}

const pick = (frameId: string, where: SelectionWhere | null, extra: { rev?: number; page?: string; stashId?: string; tag?: string; text?: string; surface?: "canvas" | "panel" } = {}) =>
  act(() =>
    setSiteSelection(
      { makeId: MAKE, rev: extra.rev ?? 3, page: extra.page ?? "index", stashId: extra.stashId ?? "s9", tag: extra.tag ?? "p", text: extra.text ?? "Selected work" },
      { surface: extra.surface ?? "canvas", canvasId: extra.surface === "panel" ? null : "c1", frameId: extra.surface === "panel" ? null : frameId },
      where ?? undefined,
    ),
  );
const inWork: SelectionWhere = { section: "work", shared: null };
const byId = (id: string) => screen.queryByTestId(id) as HTMLButtonElement | null;
const openMenu = async (frameId: string) => act(async () => void fireEvent.click(screen.getByTestId(`site-bar-structure-${frameId}`)));

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  __resetInteract();
  __resetFrameViews();
  setSiteSelection(null);
  current = null;
  serverRev = 3;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("frame bar structure actions (S3b-2b decision 10)", () => {
  it("a pick inside a keyed middle section offers all four actions; Move up and Move down each send one batch at the picked rev", async () => {
    const c = canvas();
    const calls = stubFetch();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    const menu = screen.getByTestId(`site-bar-structure-menu-${c.ownerId}`);
    for (const a of ["remove-section", "move-up", "move-down", "remove-element"]) expect(menu.contains(byId(`site-bar-${a}-${c.ownerId}`))).toBe(true);
    // Remove element waits for the read of the picked fragment at the picked rev (WARN 3).
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    for (const a of ["remove-section", "move-up", "move-down", "remove-element"]) expect(byId(`site-bar-${a}-${c.ownerId}`)!.disabled).toBe(false);

    await act(async () => void fireEvent.click(byId(`site-bar-move-up-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "move", key: "work", position: { before: "hero" } }] });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ message: "Changed the site. Version 4 is live in the preview." }));
    expect(getSiteSelectionEntry()).toBeNull(); // the pick is consumed

    await pick(c.ownerId, inWork, { rev: 4 });
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-move-down-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(2));
    expect(changes(calls)[1]!.body).toEqual({ expectRev: 4, ops: [{ op: "move", key: "work", position: { after: "quote" } }] });
  });

  it("Remove section asks once with the section's name; Cancel sends nothing; Remove sends remove_section", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the section “Work” from Home?");
    expect(changes(calls)).toHaveLength(0);
    await act(async () => void fireEvent.click(byId(`site-bar-structure-cancel-${c.ownerId}`)!));
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
    expect(byId(`site-bar-structure-menu-${c.ownerId}`)).toBeNull(); // fix batch: Cancel closes the wide menu
    expect(changes(calls)).toHaveLength(0);

    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_section", key: "work" }] });
  });

  it("Remove element on a shared footer link says it leaves every page and sends remove_element; no section actions there", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, { section: null, shared: "footer" }, { stashId: "sf7", tag: "a", text: "Contact us" });
    await openMenu(c.ownerId);
    for (const a of ["remove-section", "move-up", "move-down"]) expect(byId(`site-bar-${a}-${c.ownerId}`)).toBeNull();
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await act(async () => void fireEvent.click(byId(`site-bar-remove-element-${c.ownerId}`)!));
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the link “Contact us” from the footer on every page?");
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_element", page: "index", stashId: "sf7" }] });
  });

  it("the last section cannot be removed, and a section at an end cannot move past it", async () => {
    const c = canvas();
    stubFetch();
    show(c);
    await pick(c.ownerId, { section: "hero", shared: null });
    await openMenu(c.ownerId);
    expect(byId(`site-bar-move-up-${c.ownerId}`)!.disabled).toBe(true);
    expect(byId(`site-bar-move-down-${c.ownerId}`)!.disabled).toBe(false);
    await pick(c.ownerId, { section: "quote", shared: null });
    expect(byId(`site-bar-move-up-${c.ownerId}`)!.disabled).toBe(false);
    expect(byId(`site-bar-move-down-${c.ownerId}`)!.disabled).toBe(true);

    cleanup();
    const one = canvas();
    stubFetch();
    show(one, { seed: one.state(3, { spec: { ...SPEC, pages: [{ path: "index", title: "Home", sections: [sec("hero", "Hero")] }, SPEC.pages[1]] } as never }) });
    await pick(one.ownerId, { section: "hero", shared: null }, { stashId: "s1" });
    await openMenu(one.ownerId);
    await settle();
    expect(byId(`site-bar-remove-section-${one.ownerId}`)!.disabled).toBe(true);
    expect(byId(`site-bar-move-up-${one.ownerId}`)!.disabled).toBe(true);
    expect(byId(`site-bar-move-down-${one.ownerId}`)!.disabled).toBe(true);
    expect(byId(`site-bar-remove-element-${one.ownerId}`)!.disabled).toBe(false);
  });

  it("a section key the state does not list gives no section actions (never inferred), only Remove element", async () => {
    const c = canvas();
    stubFetch();
    show(c);
    await pick(c.ownerId, { section: "ghost", shared: null });
    await openMenu(c.ownerId);
    expect(byId(`site-bar-remove-section-${c.ownerId}`)).toBeNull();
    expect(byId(`site-bar-remove-element-${c.ownerId}`)).not.toBeNull();
  });

  it.each([
    ["a newer pick", async (c: Canvas) => void (await pick(c.ownerId, inWork, { stashId: "s10" }))],
    ["a page change", async (c: Canvas) => void act(() => setFramePage(c.ownerId, "about"))],
    ["a new rev", async (c: Canvas, h: ReturnType<typeof show>) => void act(() => void h.qc.setQueryData(siteKey(MAKE), c.state(4)))],
    ["a lock by a peer", async (c: Canvas) => void act(() => lock(c.doc, c.ownerId))],
  ])("a confirmation after %s sends nothing and says to pick again", async (_name, change) => {
    const c = canvas();
    const calls = stubFetch();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const h = show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    await change(c, h);
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    expect(changes(calls)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: STALE_SELECTION });
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
  });

  it("a double click while the change is in flight sends one batch", async () => {
    const c = canvas();
    let answer: (r: Response) => void = () => {};
    const calls = stubFetch(() => new Promise<Response>((r) => (answer = r)));
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    const up = byId(`site-bar-move-up-${c.ownerId}`)!;
    await act(async () => {
      fireEvent.click(up);
      fireEvent.click(up);
    });
    expect(changes(calls)).toHaveLength(1);
    await act(async () => answer(ok(4)));
    expect(changes(calls)).toHaveLength(1);
  });

  it("no actions for a locked owner frame, a page view, a panel pick or another frame's pick", async () => {
    const locked = canvas({ locked: true });
    stubFetch();
    show(locked);
    await pick(locked.ownerId, inWork);
    expect(screen.getByTestId(`site-bar-${locked.ownerId}`)).toBeTruthy();
    expect(byId(`site-bar-structure-${locked.ownerId}`)).toBeNull();
    expect(byId(`site-bar-remove-element-${locked.ownerId}`)).toBeNull();
    cleanup();

    const v = canvas();
    stubFetch();
    show(v, { selected: [v.viewId] });
    await pick(v.viewId, { section: "story", shared: null }, { page: "about" });
    expect(screen.getByTestId(`site-bar-${v.viewId}`)).toBeTruthy();
    expect(byId(`site-bar-structure-${v.viewId}`)).toBeNull(); // a page view never offers them
    expect(byId(`site-bar-remove-element-${v.viewId}`)).toBeNull();
    cleanup();

    const c = canvas();
    stubFetch();
    show(c);
    await pick(c.viewId, { section: "story", shared: null }, { page: "about" });
    expect(byId(`site-bar-structure-${c.ownerId}`)!.disabled).toBe(true); // the owner's trigger: a view's pick is not its own

    await pick(c.ownerId, inWork, { surface: "panel" });
    expect(byId(`site-bar-structure-${c.ownerId}`)!.disabled).toBe(true);
    await pick(c.otherId, inWork);
    expect(byId(`site-bar-structure-${c.ownerId}`)!.disabled).toBe(true);
    await pick(c.ownerId, null); // a pick without its place (an older preview) is not a target
    expect(byId(`site-bar-structure-${c.ownerId}`)!.disabled).toBe(true);
    await pick(c.ownerId, inWork);
    expect(byId(`site-bar-structure-${c.ownerId}`)!.disabled).toBe(false);
  });

  it("the trigger counts in the fold with or without a pick; the folded bar reaches every action in the Site menu", async () => {
    const zoom = 460 / 1440; // above the 440 px minimum, below it plus the structure trigger
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c, { zoom });
    expect(screen.getByTestId(`site-bar-${c.ownerId}`).hasAttribute("data-compact")).toBe(true);
    await pick(c.ownerId, inWork);
    expect(screen.getByTestId(`site-bar-${c.ownerId}`).hasAttribute("data-compact")).toBe(true);
    expect(byId(`site-bar-structure-${c.ownerId}`)).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId(`site-bar-more-${c.ownerId}`)));
    const menu = screen.getByTestId(`site-bar-menu-${c.ownerId}`);
    for (const a of ["remove-section", "move-up", "move-down", "remove-element"]) expect(menu.contains(byId(`site-bar-${a}-${c.ownerId}`))).toBe(true);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await act(async () => void fireEvent.click(byId(`site-bar-remove-element-${c.ownerId}`)!));
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the paragraph “Selected work” from Home?");
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_element", page: "index", stashId: "s9" }] });

    cleanup();
    const bare = canvas({ locked: true }); // no structure trigger: the same width keeps the full bar
    stubFetch();
    show(bare, { zoom });
    expect(screen.getByTestId(`site-bar-${bare.ownerId}`).hasAttribute("data-compact")).toBe(false);
  });

  it.each([
    { agent: false, generation: false, authorityKey: "member" },
    { agent: true, generation: false, authorityKey: "operator" },
  ])("done check 19: Google mode ($authorityKey) shows no structure controls", async (caps) => {
    const c = canvas();
    stubFetch();
    show(c, { caps });
    await pick(c.ownerId, inWork);
    expect(screen.queryByTestId(`site-bar-structure-${c.ownerId}`)).toBeNull();
    expect(screen.queryByTestId(`site-bar-remove-element-${c.ownerId}`)).toBeNull();
  });
});

/** A pick through the real path: Devices, the phone view made active, and a message from its window through the gate. */
async function gatePick(c: Canvas, data: Record<string, unknown>) {
  await act(async () => void fireEvent.click(screen.getByTestId(`site-bar-devices-${c.ownerId}`)));
  await act(async () => void fireEvent.click(screen.getByTestId(`site-device-label-phone-${c.ownerId}`)));
  const phone = screen.getByTestId(`site-device-preview-phone-${c.ownerId}`) as HTMLIFrameElement;
  const msg = { type: "stash-site-select", stashId: "s9", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Selected work", tag: "p", editable: true, href: null, alt: null, ...data };
  await act(async () => void window.dispatchEvent(new MessageEvent("message", { source: phone.contentWindow, data: msg })));
}

describe("fix batch BLOCK 1: where a pick is comes only from a current, consistent preview message", () => {
  it("an old-format pick (no section, no shared) keeps the selection but offers no structure action", async () => {
    const c = canvas();
    const calls = stubFetch();
    show(c);
    await gatePick(c, { stashId: "sf7", tag: "a", text: "Contact us" });
    const entry = getSiteSelectionEntry();
    expect(entry?.selection).toMatchObject({ makeId: MAKE, rev: 3, page: "index", stashId: "sf7" }); // chat and text selection still work
    expect(entry?.where).toBeNull(); // undefined stays distinct from "no section, not shared"
    expect(byId(`site-bar-structure-${c.ownerId}`)!.disabled).toBe(true);
    expect(changes(calls)).toHaveLength(0);
  });

  it("a current shared pick reaches the toolbar and asks with the all-pages wording", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await gatePick(c, { stashId: "sf7", tag: "a", text: "Contact us", section: null, shared: "footer" });
    expect(getSiteSelectionEntry()?.where).toEqual({ section: null, shared: "footer" });
    await openMenu(c.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await act(async () => void fireEvent.click(byId(`site-bar-remove-element-${c.ownerId}`)!));
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the link “Contact us” from the footer on every page?");
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_element", page: "index", stashId: "sf7" }] });
  });

  it("a message whose section and shared part contradict each other is not a pick at all", async () => {
    const c = canvas();
    stubFetch();
    show(c);
    await gatePick(c, { section: "work", shared: "footer" });
    expect(getSiteSelectionEntry()).toBeNull();
  });

  it("the all-pages wording needs the verified part: a pick that claims the footer for a section element offers no Remove element", async () => {
    const c = canvas();
    stubFetch();
    show(c);
    await pick(c.ownerId, { section: null, shared: "footer" }, { stashId: "s9" }); // s9 is in the section "work", not the footer
    await openMenu(c.ownerId);
    await settle();
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true);
  });
});

describe("fix batch WARN 3: Remove element only for an element the writer can remove, from the rev-bound read", () => {
  it.each([
    ["a generated section wrapper", "sw5"],
    ["a repaired or ambiguous node", "s12"],
    ["an authored root that must stay", "sr6"],
  ])("%s: section actions stay, Remove element is unavailable", async (_name, stashId) => {
    const c = canvas();
    const calls = stubFetch();
    show(c);
    await pick(c.ownerId, inWork, { stashId });
    await openMenu(c.ownerId);
    await waitFor(() => expect(reads(calls).length).toBeGreaterThan(0));
    await settle();
    for (const a of ["remove-section", "move-up", "move-down"]) expect(byId(`site-bar-${a}-${c.ownerId}`)!.disabled).toBe(false);
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true);
    expect(reads(calls)[0]!.url).toContain("page=index");
    expect(reads(calls)[0]!.url).toContain("section=work");
  });

  it.each([
    ["the read has not answered", () => new Promise<Response>(() => {})],
    ["the read failed", () => json({ error: "boom" }, 500)],
    ["the read is of another rev", (u: URL) => projection(u).json().then((b: Record<string, unknown>) => json({ ...b, rev: 4 }))],
    ["the read was cut short and does not list it", (u: URL) => projection(u).json().then((b: { fragments: { elements: unknown[] }[] }) => json({ ...b, fragments: b.fragments.map((f: { elements: unknown[] }) => ({ ...f, elements: [], incomplete: true })), truncated: true, total: { fragments: 1, elements: 3 } }))],
  ])("fails closed when %s", async (_name, read) => {
    const c = canvas();
    stubFetch(undefined, read as ReadAnswer);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await settle();
    await settle();
    expect(byId(`site-bar-remove-section-${c.ownerId}`)!.disabled).toBe(false);
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true);
  });

  it("a site with an unkeyed section shows the rebuild help and no structure action; nothing is sent", async () => {
    const c = canvas();
    const calls = stubFetch();
    const legacy = { ...SPEC, pages: [{ ...SPEC.pages[0], sections: [{ name: "Hero", html: "<section><p>Hero</p></section>" }, sec("work", "Work")] }, SPEC.pages[1]] };
    show(c, { seed: c.state(3, { spec: legacy } as never) });
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    expect(screen.getByTestId(`site-bar-structure-legacy-${c.ownerId}`).textContent).toBe("This version cannot be edited in place. Rebuild from the stored description to use section and element actions.");
    for (const a of ["remove-section", "move-up", "move-down", "remove-element"]) expect(byId(`site-bar-${a}-${c.ownerId}`)).toBeNull();
    expect(changes(calls)).toHaveLength(0);
  });
});

describe("fix batch WARN 4: the confirmation reads the target from live state, not from the last render", () => {
  it.each([
    ["a source layer arrives before the frame draws again (Source view: no build shown)", (c: Canvas) => void addShape(c.doc, { frameId: c.ownerId, shape: "rect", x: 10, y: 10, width: 50, height: 50, name: "Block" }, U)],
    ["the shown page changes before the frame draws again", (c: Canvas) => setFramePage(c.ownerId, "about")],
    ["the frame is hidden before the frame draws again", (c: Canvas) => void c.doc.getMap<Y.Map<unknown>>("artboards").get(c.ownerId)!.set("visible", false)],
  ])("%s: Remove sends nothing and says to pick again", async (_name, change) => {
    const c = canvas();
    const calls = stubFetch();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    const confirm = byId(`site-bar-structure-confirm-${c.ownerId}`)!;
    await act(async () => {
      change(c);
      fireEvent.click(confirm); // same tick: the bar has not drawn the change yet
    });
    expect(changes(calls)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: STALE_SELECTION });
  });
});

describe("fix batch WARN 5: what a refused Remove leaves behind", () => {
  it("409: the question and menu close, the captured pick goes, the refresh notice shows, and a repeat confirm sends nothing while it refreshes", async () => {
    const c = canvas();
    const calls = stubFetch(() => json({ error: "The site changed: it is at rev 4 now.", rev: 4 }, 409));
    const h = show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
    expect(byId(`site-bar-structure-menu-${c.ownerId}`)).toBeNull();
    expect(getSiteSelectionEntry()).toBeNull();
    expect(siteController(h.qc).get(MAKE).error).toBe(REFRESHING); // the state refetch hangs: still refreshing
    expect(screen.getByText(REFRESHING)).toBeTruthy();

    await pick(c.ownerId, inWork); // picked again on the same rev before the refresh answered
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await settle();
    expect(changes(calls)).toHaveLength(1);
  });

  it("409: a newer pick made while the change was in flight stays", async () => {
    const c = canvas();
    let answer: (r: Response) => void = () => {};
    const calls = stubFetch(() => new Promise<Response>((r) => (answer = r)));
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await pick(c.ownerId, inWork, { stashId: "s10", text: "More work" });
    await act(async () => answer(json({ error: "The site changed.", rev: 4 }, 409)));
    await settle();
    expect(getSiteSelectionEntry()?.selection.stashId).toBe("s10");
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
  });

  it("422: the real reason shows, the consumed question closes, the pick stays", async () => {
    const c = canvas();
    const reason = "operation 0: remove the section instead of its authored root";
    const calls = stubFetch(() => json({ error: reason, code: "structure" }, 422));
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await act(async () => void fireEvent.click(byId(`site-bar-remove-element-${c.ownerId}`)!));
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
    expect(getSiteSelectionEntry()?.selection.stashId).toBe("s9");
  });
});

/** Focus, then activate as a keyboard does (Enter or Space on a button clicks it). */
const key = async (el: HTMLElement) => act(async () => (el.focus(), void fireEvent.click(el)));
const focused = () => document.activeElement;

describe("fix batch WARN 6 and the lead's Cancel item: focus and where Cancel goes", () => {
  it("wide: the question focuses Cancel; Cancel closes the menu and returns to the trigger; Escape returns to the frame; success returns to a surviving control or the frame", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork, { tag: "h2", text: "Visit" });
    const trigger = byId(`site-bar-structure-${c.ownerId}`)!;
    await key(trigger);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    expect(focused()).toBe(byId(`site-bar-structure-cancel-${c.ownerId}`));
    await key(byId(`site-bar-structure-cancel-${c.ownerId}`)!);
    expect(byId(`site-bar-structure-menu-${c.ownerId}`)).toBeNull(); // Cancel closes the structure menu
    expect(focused()).toBe(trigger);

    await key(trigger);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await act(async () => void fireEvent.keyDown(focused()!, { key: "Escape" }));
    expect(byId(`site-bar-structure-menu-${c.ownerId}`)).toBeNull();
    expect(focused()).toBe(screen.getByTestId(`maker-frame-${c.ownerId}`));

    await key(trigger);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await key(byId(`site-bar-remove-element-${c.ownerId}`)!);
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the heading “Visit” from Home?"); // no level number
    await key(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    // The pick is consumed, so the trigger is disabled: focus goes to the frame, never lost on the removed button.
    expect(focused()).toBe(screen.getByTestId(`maker-frame-${c.ownerId}`));
  });

  it("the remove question names a heading without its level (the outline keeps its labels)", async () => {
    const c = canvas();
    stubFetch();
    show(c);
    await pick(c.ownerId, inWork, { tag: "h2", text: "Visit" });
    await openMenu(c.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await act(async () => void fireEvent.click(byId(`site-bar-remove-element-${c.ownerId}`)!));
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the heading “Visit” from Home?");
    expect(tagLabel("h2")).toBe("Heading 2");
  });

  it("wide: a success after focus left the menu leaves focus where it is", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await key(byId(`site-bar-structure-${c.ownerId}`)!);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    const interact = byId(`site-bar-interact-${c.ownerId}`)!;
    act(() => interact.focus());
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(focused()).toBe(interact);
  });

  it("folded: the question focuses Cancel; Cancel returns to the Site menu list on the item that asked; Escape returns to the frame; success returns to the Site control", async () => {
    const zoom = 460 / 1440;
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c, { zoom });
    await pick(c.ownerId, inWork);
    const toggle = byId(`site-bar-more-${c.ownerId}`)!;
    await key(toggle);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    expect(focused()).toBe(byId(`site-bar-structure-cancel-${c.ownerId}`));
    await key(byId(`site-bar-structure-cancel-${c.ownerId}`)!);
    const menu = screen.getByTestId(`site-bar-menu-${c.ownerId}`); // the Site menu stays, with its list
    for (const a of ["remove-section", "move-up", "move-down", "remove-element"]) expect(menu.contains(byId(`site-bar-${a}-${c.ownerId}`))).toBe(true);
    expect(focused()).toBe(byId(`site-bar-remove-section-${c.ownerId}`));

    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await act(async () => void fireEvent.keyDown(focused()!, { key: "Escape" }));
    expect(byId(`site-bar-menu-${c.ownerId}`)).toBeNull();
    expect(focused()).toBe(screen.getByTestId(`maker-frame-${c.ownerId}`));

    await key(toggle);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await key(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(focused()).toBe(byId(`site-bar-more-${c.ownerId}`));
  });

  it("a stale confirmation closes and returns focus to the Site control (folded) when focus was in the menu", async () => {
    const zoom = 460 / 1440;
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c, { zoom });
    await pick(c.ownerId, inWork);
    await key(byId(`site-bar-more-${c.ownerId}`)!);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await pick(c.ownerId, inWork, { stashId: "s10" });
    await key(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    expect(changes(calls)).toHaveLength(0);
    expect(focused()).toBe(byId(`site-bar-more-${c.ownerId}`));
  });
});

describe("last batch R1: a section action never waits on the element read", () => {
  it("Remove section asked while the read is pending: the read then answers, and Remove sends one batch; Remove element stays closed until the read", async () => {
    const c = canvas();
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const calls = stubFetch(undefined, async (u) => (await gate, projection(u)));
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await settle();
    expect(reads(calls)).toHaveLength(1);
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true); // fails closed while the read is pending
    await act(async () => void fireEvent.click(byId(`site-bar-remove-section-${c.ownerId}`)!));
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the section “Work” from Home?");
    await act(async () => answer());
    await settle();
    await settle();
    await act(async () => void fireEvent.click(byId(`site-bar-structure-confirm-${c.ownerId}`)!));
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_section", key: "work" }] });
    expect(spy).not.toHaveBeenCalledWith({ message: STALE_SELECTION });
  });

  it("Remove element still rechecks removability: the read marks the element not removable before confirm, and Remove sends nothing", async () => {
    const c = canvas();
    const calls = stubFetch();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const { qc } = show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await act(async () => void fireEvent.click(byId(`site-bar-remove-element-${c.ownerId}`)!));
    const confirm = byId(`site-bar-structure-confirm-${c.ownerId}`)!;
    type Read = { fragments: { elements: { stashId: string; removable?: false }[] }[] };
    await act(async () => {
      qc.setQueriesData<Read>({ queryKey: ["site-read"] }, (d) => d && { ...d, fragments: d.fragments.map((f) => ({ ...f, elements: f.elements.map((e) => (e.stashId === "s9" ? { ...e, removable: false as const } : e)) })) });
      fireEvent.click(confirm); // same tick: the bar has not drawn the new read yet
    });
    expect(changes(calls)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: STALE_SELECTION });
  });
});

describe("last batch R2: the legacy help note has a readable width in the wide menu", () => {
  const legacySeed = (c: Canvas) => c.state(3, { spec: { ...SPEC, pages: [{ ...SPEC.pages[0], sections: [{ name: "Hero", html: "<section><p>Hero</p></section>" }, sec("work", "Work")] }, SPEC.pages[1]] } } as never);
  it("wide: the note, the menu's only child, has a fixed readable width (never w-0); folded: it keeps the Site menu's width", async () => {
    const c = canvas();
    stubFetch();
    show(c, { seed: legacySeed(c) });
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    const note = screen.getByTestId(`site-bar-structure-legacy-${c.ownerId}`);
    expect(screen.getByTestId(`site-bar-structure-menu-${c.ownerId}`).children).toHaveLength(1);
    expect(note.classList.contains("w-0")).toBe(false);
    expect(note.classList.contains("w-[260px]")).toBe(true);

    cleanup();
    const f = canvas();
    stubFetch();
    show(f, { seed: legacySeed(f), zoom: 460 / 1440 });
    await pick(f.ownerId, inWork);
    await act(async () => void fireEvent.click(screen.getByTestId(`site-bar-more-${f.ownerId}`)));
    const folded = screen.getByTestId(`site-bar-structure-legacy-${f.ownerId}`);
    expect(screen.getByTestId(`site-bar-menu-${f.ownerId}`).contains(folded)).toBe(true);
    expect([...folded.classList].filter((k) => k.startsWith("w-") || k.startsWith("min-w-"))).toEqual(["w-0", "min-w-full"]);
  });
});
