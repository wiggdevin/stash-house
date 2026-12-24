import { addShape, createCanvasDoc, createFrame, listFrames } from "@stash/doc";
import type { FrameNode, SiteState } from "@stash/schema";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { AgentCapabilityProvider, type AgentCapabilities } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import * as toast from "@/library/Toast";
import { REFRESHING, siteController } from "@/maker/site/controller";
import { setFramePage } from "@/maker/site/frame-view";
import { Overlay } from "@/maker/site/overlay";
import { tagLabel } from "@/maker/site/outline";
import { STALE_SELECTION } from "@/maker/site/recheck";
import { getSiteSelectionEntry, setSiteSelection, type SelectionWhere } from "@/maker/site/selection-store";
import { siteKey } from "@/maker/site/useSite";
import { jsonRes, makeQc, resetSiteUi, settle, siteVer, TWO_PAGES } from "./ui-helpers";

const MAKE = `m_${"b".repeat(32)}`;
const U = "local-user" as const;
const sec = (key: string, name: string) => ({ key, name, html: `<section><p>${name}</p></section>` });
const SPEC = {
  title: "Drop", lang: "en", palette: [], fontItemIds: [], mode: "static",
  footer: { html: `<p><a href="contact">Contact us</a></p>` },
  pages: [
    { path: "index", title: "Home", sections: [sec("hero", "Hero"), sec("work", "Work"), sec("quote", "Quote")] },
    { path: "about", title: "About", sections: [sec("story", "Story")] },
  ],
};
const rd = (stashId: string, tag: string, text: string | null, removable?: false) => ({ stashId, tag, text, href: null, alt: null, ...(removable === false ? { removable } : {}) });
const READ_FRAGMENTS = [
  { page: "index", part: "section", key: "hero", name: "Hero", elements: [rd("s1", "p", "Hero")] },
  { page: "index", part: "section", key: "work", name: "Work", elements: [rd("sr6", "section", "Work root", false), rd("s9", "p", "Selected work"), rd("s10", "p", "More work")] },
  { page: "index", part: "section", key: "quote", name: "Quote", elements: [rd("s11", "p", "Quote")] },
  { page: "index", part: "footer", key: null, name: null, elements: [rd("sf7", "a", "Contact us")] },
  { page: "about", part: "section", key: "story", name: "Story", elements: [rd("s20", "p", "Story")] },
  { page: "about", part: "footer", key: null, name: null, elements: [rd("sf8", "a", "Contact us")] },
];

type Call = { url: string; method: string; body: unknown };
type ReadAnswer = (url: URL) => Response | Promise<Response>;
let serverRev = 3;
let current: Canvas | null = null;

const projection = (url: URL): Response => {
  const page = url.searchParams.get("page");
  const section = url.searchParams.get("section");
  const fragments = READ_FRAGMENTS.filter((f) => (!page || f.page === page) && (!section || (section.startsWith("@") ? f.part === section.slice(1) : f.key === section)));
  if (!fragments.length) return jsonRes({ error: `no section "${section}" on page "${page}"` }, 400);
  return jsonRes({ makeId: MAKE, rev: serverRev, title: "Drop", pages: TWO_PAGES.map((p) => ({ path: p.path, title: p.title, sections: [] })), fragments });
};

const lock = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)!.set("locked", true);
function canvas({ locked = false } = {}) {
  const doc = createCanvasDoc();
  const ownerId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, U);
  const otherId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Other", x: 4000, y: 0, makeId: null }, U);
  const viewId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "About", x: 0, y: 3000, makeId: MAKE, sitePage: "about" }, U);
  if (locked) lock(doc, ownerId);
  const state = (rev = 3, extra: Partial<SiteState> = {}): SiteState =>
    ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId: ownerId, rev, pages: TWO_PAGES, versions: [siteVer(rev, { pages: TWO_PAGES })], spec: SPEC, lastExport: null, ...extra }) as unknown as SiteState;
  return { doc, ownerId, otherId, viewId, state, frames: () => listFrames(doc) as FrameNode[] };
}
type Canvas = ReturnType<typeof canvas>;

const ok = (rev: number) => {
  serverRev = rev;
  return jsonRes({ state: current!.state(rev), version: siteVer(rev, { note: "Changed the site", pages: TWO_PAGES }) });
};
function stubFetch(change: (c: Call) => Promise<Response> | Response = (c) => ok((c.body as { expectRev: number }).expectRev + 1), read: ReadAnswer = projection) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (call.method === "POST" && call.url.endsWith("/site/change")) return change(call);
    const u = new URL(call.url, "http://127.0.0.1");
    if (call.method === "GET" && u.searchParams.get("view") === "read") return read(u);
    return new Promise<Response>(() => {});
  }));
  return calls;
}
const reads = (calls: Call[]) => calls.filter((c) => c.method === "GET" && c.url.includes("view=read"));
const changes = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.endsWith(`/api/makes/${MAKE}/site/change`));

function show(c: Canvas, opts: { zoom?: number; seed?: SiteState; caps?: AgentCapabilities; selected?: string[] } = {}) {
  current = c;
  const qc = makeQc();
  qc.setQueryData(siteKey(MAKE), opts.seed ?? c.state());
  const tree = (): ReactNode => {
    const body = (
      <QueryClientProvider client={qc}>
        {c.frames().map((f) => <div key={f.id} data-testid={`maker-frame-${f.id}`} role="group" tabIndex={-1} />)}
        <Overlay canvasId="c1" doc={c.doc} frames={c.frames()} childrenOf={new Map()} selected={new Set(opts.selected ?? [c.ownerId])} zoom={opts.zoom ?? 0.5} view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }} />
      </QueryClientProvider>
    );
    return opts.caps ? <AgentCapabilityProvider capabilities={opts.caps}>{body}</AgentCapabilityProvider> : body;
  };
  const view = render(tree());
  return { qc, rerender: () => view.rerender(tree()) };
}

const pick = (frameId: string, where: SelectionWhere | null, extra: { rev?: number; page?: string; stashId?: string; tag?: string; text?: string; surface?: "canvas" | "panel" } = {}) =>
  act(() => setSiteSelection(
    { makeId: MAKE, rev: extra.rev ?? 3, page: extra.page ?? "index", stashId: extra.stashId ?? "s9", tag: extra.tag ?? "p", text: extra.text ?? "Selected work" },
    { surface: extra.surface ?? "canvas", canvasId: extra.surface === "panel" ? null : "c1", frameId: extra.surface === "panel" ? null : frameId },
    where ?? undefined,
  ));
const inWork: SelectionWhere = { section: "work", shared: null };
const byId = (id: string) => screen.queryByTestId(id) as HTMLButtonElement | null;
const click = async (el: HTMLElement) => act(async () => void fireEvent.click(el));
const openMenu = async (frameId: string) => {
  const more = screen.getByTestId(`site-bar-more-${frameId}`);
  if (more.getAttribute("aria-expanded") === "false") await click(more);
};
const key = async (el: HTMLElement) => act(async () => (el.focus(), void fireEvent.click(el)));
const focused = () => document.activeElement;
const ACTIONS = ["remove-section", "move-up", "move-down", "remove-element"] as const;
const offered = (frameId: string) => ACTIONS.filter((a) => byId(`site-bar-${a}-${frameId}`));

async function gatePick(c: Canvas, data: Record<string, unknown>) {
  if (!screen.queryByTestId(`site-device-label-phone-${c.ownerId}`)) {
    await openMenu(c.ownerId);
    await click(screen.getByTestId(`site-bar-devices-${c.ownerId}`));
  }
  await click(screen.getByTestId(`site-device-label-phone-${c.ownerId}`));
  const phone = screen.getByTestId(`site-device-preview-phone-${c.ownerId}`) as HTMLIFrameElement;
  const msg = { type: "stash-site-select", stashId: "s9", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Selected work", tag: "p", editable: true, href: null, alt: null, ...data };
  await act(async () => void window.dispatchEvent(new MessageEvent("message", { source: phone.contentWindow, data: msg })));
}

afterEach(() => { __resetAgentStores(); resetSiteUi(); current = null; serverRev = 3; });

describe("frame bar structure actions", () => {
  it("offers all four actions on middle section; Move up/down send batches at picked rev and consume pick", async () => {
    const c = canvas();
    const calls = stubFetch();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    const menu = screen.getByTestId(`site-bar-menu-${c.ownerId}`);
    for (const a of ACTIONS) expect(menu.contains(byId(`site-bar-${a}-${c.ownerId}`))).toBe(true);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    for (const a of ACTIONS) expect(byId(`site-bar-${a}-${c.ownerId}`)!.disabled).toBe(false);

    await click(byId(`site-bar-move-up-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "move", key: "work", position: { before: "hero" } }] });
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ message: "Changed the site. Version 4 is live in the preview." }));
    expect(getSiteSelectionEntry()).toBeNull();
    expect(byId(`site-bar-menu-${c.ownerId}`)).toBeNull();

    await pick(c.ownerId, inWork, { rev: 4 });
    await openMenu(c.ownerId);
    await click(byId(`site-bar-move-down-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(2));
    expect(changes(calls)[1]!.body).toEqual({ expectRev: 4, ops: [{ op: "move", key: "work", position: { after: "quote" } }] });
  });

  it("Remove section asks once, Cancel returns to the items without sending, Confirm sends remove_section; double-click dedupes", async () => {
    const c = canvas();
    let answer: (r: Response) => void = () => {};
    const calls = stubFetch(() => new Promise<Response>((r) => (answer = r)));
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await click(byId(`site-bar-remove-section-${c.ownerId}`)!);
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the section “Work” from Home?");
    await click(byId(`site-bar-structure-cancel-${c.ownerId}`)!);
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
    expect(offered(c.ownerId)).toEqual([...ACTIONS]);
    expect(changes(calls)).toHaveLength(0);

    await openMenu(c.ownerId);
    await click(byId(`site-bar-remove-section-${c.ownerId}`)!);
    const confirm = byId(`site-bar-structure-confirm-${c.ownerId}`)!;
    await act(async () => { fireEvent.click(confirm); fireEvent.click(confirm); });
    expect(changes(calls)).toHaveLength(1);
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_section", key: "work" }] });
    await act(async () => answer(ok(4)));
    expect(changes(calls)).toHaveLength(1);
  });

  it("shared footer link uses all-pages wording and no section actions; edges/single/unknown section gate actions", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, { section: null, shared: "footer" }, { stashId: "sf7", tag: "a", text: "Contact us" });
    await openMenu(c.ownerId);
    for (const a of ["remove-section", "move-up", "move-down"]) expect(byId(`site-bar-${a}-${c.ownerId}`)).toBeNull();
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await click(byId(`site-bar-remove-element-${c.ownerId}`)!);
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the link “Contact us” from the footer on every page?");
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_element", page: "index", stashId: "sf7" }] });

    await pick(c.ownerId, { section: "hero", shared: null }, { rev: 4 });
    await openMenu(c.ownerId);
    expect(byId(`site-bar-move-up-${c.ownerId}`)!.disabled).toBe(true);
    expect(byId(`site-bar-move-down-${c.ownerId}`)!.disabled).toBe(false);
    await pick(c.ownerId, { section: "quote", shared: null }, { rev: 4 });
    expect(byId(`site-bar-move-up-${c.ownerId}`)!.disabled).toBe(false);
    expect(byId(`site-bar-move-down-${c.ownerId}`)!.disabled).toBe(true);
    await pick(c.ownerId, { section: "ghost", shared: null }, { rev: 4 });
    expect(byId(`site-bar-remove-section-${c.ownerId}`)).toBeNull();
    expect(byId(`site-bar-remove-element-${c.ownerId}`)).not.toBeNull();

    cleanup();
    serverRev = 3;
    const one = canvas();
    stubFetch();
    show(one, { seed: one.state(3, { spec: { ...SPEC, pages: [{ path: "index", title: "Home", sections: [sec("hero", "Hero")] }, SPEC.pages[1]] } as never }) });
    await pick(one.ownerId, { section: "hero", shared: null }, { stashId: "s1" });
    await openMenu(one.ownerId);
    await settle();
    for (const a of ["remove-section", "move-up", "move-down"]) expect(byId(`site-bar-${a}-${one.ownerId}`)!.disabled).toBe(true);
    expect(byId(`site-bar-remove-element-${one.ownerId}`)!.disabled).toBe(false);
  });

  it("hides or disables structure actions for locked frames, page views, panel/other/null picks, and Google mode", async () => {
    const locked = canvas({ locked: true });
    stubFetch();
    show(locked);
    await pick(locked.ownerId, inWork);
    await openMenu(locked.ownerId);
    expect(offered(locked.ownerId)).toEqual([]);
    cleanup();

    const v = canvas();
    stubFetch();
    show(v, { selected: [v.viewId] });
    await pick(v.viewId, { section: "story", shared: null }, { page: "about" });
    await openMenu(v.viewId);
    expect(offered(v.viewId)).toEqual([]);
    cleanup();

    const c = canvas();
    stubFetch();
    show(c);
    await openMenu(c.ownerId);
    for (const run of [
      () => pick(c.viewId, { section: "story", shared: null }, { page: "about" }),
      () => pick(c.ownerId, inWork, { surface: "panel" }),
      () => pick(c.otherId, inWork),
      () => pick(c.ownerId, null),
    ]) {
      await run();
      expect(offered(c.ownerId)).toEqual([]);
    }
    await pick(c.ownerId, inWork);
    expect(offered(c.ownerId)).toEqual([...ACTIONS]);

    for (const caps of [{ agent: false, generation: false, authorityKey: "member" }, { agent: true, generation: false, authorityKey: "operator" }] as AgentCapabilities[]) {
      cleanup();
      const g = canvas();
      stubFetch();
      show(g, { caps });
      await pick(g.ownerId, inWork);
      expect(byId(`site-bar-${g.ownerId}`)).toBeNull();
    }
  });

  it("folds a small frame's bar and exposes all actions in the Site menu", async () => {
    const zoom = 300 / 1440;
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c, { zoom });
    expect(screen.getByTestId(`site-bar-${c.ownerId}`).hasAttribute("data-compact")).toBe(true);
    await pick(c.ownerId, inWork);
    expect(offered(c.ownerId)).toEqual([]);
    await click(screen.getByTestId(`site-bar-more-${c.ownerId}`));
    const menu = screen.getByTestId(`site-bar-menu-${c.ownerId}`);
    for (const a of ACTIONS) expect(menu.contains(byId(`site-bar-${a}-${c.ownerId}`))).toBe(true);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await click(byId(`site-bar-remove-element-${c.ownerId}`)!);
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the paragraph “Selected work” from Home?");
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    expect(changes(calls)[0]!.body).toEqual({ expectRev: 3, ops: [{ op: "remove_element", page: "index", stashId: "s9" }] });

    cleanup();
    const bare = canvas({ locked: true });
    stubFetch();
    show(bare, { zoom: 320 / 1440 });
    expect(screen.getByTestId(`site-bar-${bare.ownerId}`).hasAttribute("data-compact")).toBe(false);
  });

  it.each<[string, (c: Canvas, h: ReturnType<typeof show>) => Promise<void> | void]>([
    ["a newer pick", async (c) => void (await pick(c.ownerId, inWork, { stashId: "s10" }))],
    ["a page change", (c) => setFramePage(c.ownerId, "about")],
    ["a new rev", (c, h) => void h.qc.setQueryData(siteKey(MAKE), c.state(4))],
    ["a peer lock", (c) => void lock(c.doc, c.ownerId)],
    ["a source layer arriving", (c) => void addShape(c.doc, { frameId: c.ownerId, shape: "rect", x: 10, y: 10, width: 50, height: 50, name: "Block" }, U)],
    ["hiding the frame", (c) => void c.doc.getMap<Y.Map<unknown>>("artboards").get(c.ownerId)!.set("visible", false)],
  ])("stale confirmation after %s sends nothing and notifies", async (_name, mutate) => {
    const c = canvas();
    const calls = stubFetch();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const h = show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await click(byId(`site-bar-remove-section-${c.ownerId}`)!);
    const confirm = byId(`site-bar-structure-confirm-${c.ownerId}`)!;
    await act(async () => { await mutate(c, h); fireEvent.click(confirm); });
    expect(changes(calls)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: STALE_SELECTION });
    expect(byId(`site-bar-structure-question-${c.ownerId}`)).toBeNull();
  });
});

describe("preview gate, read-backed removability, and error handling", () => {
  it("gates preview messages (legacy format, shared footer, contradictory where, mismatched part)", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await gatePick(c, { stashId: "sf7", tag: "a", text: "Contact us" });
    expect(getSiteSelectionEntry()?.where).toBeNull();
    await openMenu(c.ownerId);
    expect(offered(c.ownerId)).toEqual([]);

    setSiteSelection(null);
    await gatePick(c, { section: "work", shared: "footer" });
    expect(getSiteSelectionEntry()).toBeNull();

    await gatePick(c, { stashId: "sf7", tag: "a", text: "Contact us", section: null, shared: "footer" });
    expect(getSiteSelectionEntry()?.where).toEqual({ section: null, shared: "footer" });
    await openMenu(c.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await click(byId(`site-bar-remove-element-${c.ownerId}`)!);
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the link “Contact us” from the footer on every page?");
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));

    await pick(c.ownerId, { section: null, shared: "footer" }, { rev: 4, stashId: "s9" });
    await openMenu(c.ownerId);
    await settle();
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true);
  });

  it.each([["wrapper", "sw5"], ["repaired", "s12"], ["authored root", "sr6"]])("non-removable %s keeps section actions enabled and disables Remove element", async (_name, stashId) => {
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

  it.each<[string, ReadAnswer]>([
    ["pending", () => new Promise<Response>(() => {})],
    ["failed", () => jsonRes({ error: "boom" }, 500)],
    ["wrong rev", (u) => projection(u).json().then((b: Record<string, unknown>) => jsonRes({ ...b, rev: 4 }))],
    ["truncated", (u) => projection(u).json().then((b: { fragments: { elements: unknown[] }[] }) => jsonRes({ ...b, fragments: b.fragments.map((f) => ({ ...f, elements: [], incomplete: true })), truncated: true, total: { fragments: 1, elements: 3 } }))],
  ])("fails closed on Remove element when read is %s", async (_name, read) => {
    const c = canvas();
    stubFetch(undefined, read);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await settle();
    await settle();
    expect(byId(`site-bar-remove-section-${c.ownerId}`)!.disabled).toBe(false);
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true);
  });

  it("section actions do not wait on read, while Remove element rechecks removability on confirm", async () => {
    const c = canvas();
    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const calls = stubFetch(undefined, async (u) => (await gate, projection(u)));
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await settle();
    expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(true);
    await click(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await act(async () => answer());
    await settle();
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));

    cleanup();
    serverRev = 3;
    const c2 = canvas();
    const calls2 = stubFetch();
    const { qc } = show(c2);
    await pick(c2.ownerId, inWork);
    await openMenu(c2.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c2.ownerId}`)!.disabled).toBe(false));
    await click(byId(`site-bar-remove-element-${c2.ownerId}`)!);
    const confirm = byId(`site-bar-structure-confirm-${c2.ownerId}`)!;
    type Read = { fragments: { elements: { stashId: string; removable?: false }[] }[] };
    await act(async () => {
      qc.setQueriesData<Read>({ queryKey: ["site-read"] }, (d) => d && { ...d, fragments: d.fragments.map((f) => ({ ...f, elements: f.elements.map((e) => (e.stashId === "s9" ? { ...e, removable: false as const } : e)) })) });
      fireEvent.click(confirm);
    });
    expect(changes(calls2)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: STALE_SELECTION });
  });

  it("handles 409 refresh/in-flight pick preservation and 422 reason display", async () => {
    const c = canvas();
    const calls = stubFetch(() => jsonRes({ error: "The site changed", rev: 4 }, 409));
    const h = show(c);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await click(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(getSiteSelectionEntry()).toBeNull();
    expect(siteController(h.qc).get(MAKE).error).toBe(REFRESHING);
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    await click(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await settle();
    expect(changes(calls)).toHaveLength(1);

    cleanup();
    let answer!: (r: Response) => void;
    const c2 = canvas();
    const calls2 = stubFetch(() => new Promise<Response>((r) => (answer = r)));
    show(c2);
    await pick(c2.ownerId, inWork);
    await openMenu(c2.ownerId);
    await click(byId(`site-bar-remove-section-${c2.ownerId}`)!);
    await click(byId(`site-bar-structure-confirm-${c2.ownerId}`)!);
    await waitFor(() => expect(changes(calls2)).toHaveLength(1));
    await pick(c2.ownerId, inWork, { stashId: "s10", text: "More work" });
    await act(async () => answer(jsonRes({ error: "The site changed.", rev: 4 }, 409)));
    await settle();
    expect(getSiteSelectionEntry()?.selection.stashId).toBe("s10");

    cleanup();
    const reason = "operation 0: remove the section instead of its authored root";
    const c3 = canvas();
    const calls3 = stubFetch(() => jsonRes({ error: reason, code: "structure" }, 422));
    show(c3);
    await pick(c3.ownerId, inWork);
    await openMenu(c3.ownerId);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c3.ownerId}`)!.disabled).toBe(false));
    await click(byId(`site-bar-remove-element-${c3.ownerId}`)!);
    await click(byId(`site-bar-structure-confirm-${c3.ownerId}`)!);
    await waitFor(() => expect(changes(calls3)).toHaveLength(1));
    await settle();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(getSiteSelectionEntry()?.selection.stashId).toBe("s9");
  });

  it("shows readable-width legacy rebuild note in wide and folded menus", async () => {
    const legacy = { ...SPEC, pages: [{ ...SPEC.pages[0], sections: [{ name: "Hero", html: "<section><p>Hero</p></section>" }, sec("work", "Work")] }, SPEC.pages[1]] };
    const c = canvas();
    const calls = stubFetch();
    show(c, { seed: c.state(3, { spec: legacy } as never) });
    await pick(c.ownerId, inWork);
    await openMenu(c.ownerId);
    const note = screen.getByTestId(`site-bar-structure-legacy-${c.ownerId}`);
    expect(note.textContent).toContain("Rebuild from the stored description");
    const readable = (el: HTMLElement, menu: HTMLElement) => {
      expect(menu.firstElementChild).toBe(el);
      expect(menu.classList.contains("w-56")).toBe(true);
      expect([...el.classList].filter((k) => /^(min-w-|w-|whitespace-nowrap|truncate)/.test(k))).toEqual([]);
    };
    readable(note, screen.getByTestId(`site-bar-menu-${c.ownerId}`));
    for (const a of ACTIONS) expect(byId(`site-bar-${a}-${c.ownerId}`)).toBeNull();
    expect(changes(calls)).toHaveLength(0);

    cleanup();
    const f = canvas();
    stubFetch();
    show(f, { seed: f.state(3, { spec: legacy } as never), zoom: 300 / 1440 });
    await pick(f.ownerId, inWork);
    await click(screen.getByTestId(`site-bar-more-${f.ownerId}`));
    readable(screen.getByTestId(`site-bar-structure-legacy-${f.ownerId}`), screen.getByTestId(`site-bar-menu-${f.ownerId}`));
  });
});

describe("keyboard focus & heading wording", () => {
  it("manages focus on wide Cancel, Escape, heading remove success, and external focus preservation", async () => {
    const c = canvas();
    const calls = stubFetch();
    vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    show(c);
    await pick(c.ownerId, inWork, { tag: "h2", text: "Visit" });
    const trigger = byId(`site-bar-more-${c.ownerId}`)!;
    await key(trigger);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    expect(focused()).toBe(byId(`site-bar-structure-cancel-${c.ownerId}`));
    await key(byId(`site-bar-structure-cancel-${c.ownerId}`)!);
    expect(focused()).toBe(byId(`site-bar-remove-section-${c.ownerId}`));

    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await act(async () => void fireEvent.keyDown(focused()!, { key: "Escape" }));
    expect(byId(`site-bar-menu-${c.ownerId}`)).toBeNull();
    expect(focused()).toBe(screen.getByTestId(`maker-frame-${c.ownerId}`));

    await key(trigger);
    await waitFor(() => expect(byId(`site-bar-remove-element-${c.ownerId}`)!.disabled).toBe(false));
    await key(byId(`site-bar-remove-element-${c.ownerId}`)!);
    expect(screen.getByTestId(`site-bar-structure-question-${c.ownerId}`).textContent).toBe("Remove the heading “Visit” from Home?");
    expect(tagLabel("h2")).toBe("Heading 2");
    await key(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(byId(`site-bar-menu-${c.ownerId}`)).toBeNull();
    expect(focused()).toBe(trigger);

    await pick(c.ownerId, inWork, { rev: 4 });
    await key(byId(`site-bar-more-${c.ownerId}`)!);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    const interact = byId(`site-bar-interact-${c.ownerId}`)!;
    act(() => interact.focus());
    await click(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(2));
    await settle();
    expect(focused()).toBe(interact);
  });

  it("manages focus on folded Cancel, Escape, success, and stale confirmation", async () => {
    const zoom = 300 / 1440;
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
    expect(focused()).toBe(byId(`site-bar-remove-section-${c.ownerId}`));

    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await act(async () => void fireEvent.keyDown(focused()!, { key: "Escape" }));
    expect(byId(`site-bar-menu-${c.ownerId}`)).toBeNull();
    expect(focused()).toBe(screen.getByTestId(`maker-frame-${c.ownerId}`));

    await key(toggle);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await pick(c.ownerId, inWork, { stashId: "s10" });
    await key(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    expect(changes(calls)).toHaveLength(0);
    expect(focused()).toBe(byId(`site-bar-more-${c.ownerId}`));

    await key(toggle);
    await key(byId(`site-bar-remove-section-${c.ownerId}`)!);
    await key(byId(`site-bar-structure-confirm-${c.ownerId}`)!);
    await waitFor(() => expect(changes(calls)).toHaveLength(1));
    await settle();
    expect(focused()).toBe(byId(`site-bar-more-${c.ownerId}`));
  });
});
