import { LOCAL, createCanvasDoc, createFrame, createUndoManager, getFrame, listFrames, remove, showSitePages } from "@stash/doc";
import { WORLD_LIMIT, type FrameNode, type Make, type SiteState } from "@stash/schema";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as Y from "yjs";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { exportMake } from "@/library/server/export/make-export";
import * as toast from "@/library/Toast";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { MakeActionError, makeActionsApi } from "@/maker/make-actions-api";
import { MakerPanelHost } from "@/maker/MakerPanelHost";
import { MAKER_PANELS } from "@/maker/registry";
import { siteFramesOf } from "@/maker/site/canvas-read";
import { getFramePage, setFramePage } from "@/maker/site/frame-view";
import { siteSpecFromFrames } from "@/maker/site/from-canvas";
import { getActivePreview } from "@/maker/site/interact";
import { Overlay } from "@/maker/site/overlay";
import { frameDropTarget, VIEW_DROP_OFFSET } from "@/maker/site/page-view";
import { CHANGED_DURING_SEND, recheckSiteSelection } from "@/maker/site/recheck";
import { getSiteSelection, getSiteSelectionEntry, setSiteSelection } from "@/maker/site/selection-store";
import { siteKey } from "@/maker/site/useSite";
import { frame, text } from "./canvas-golden-frames";
import { jsonRes, makeQc, resetSiteUi } from "./ui-helpers";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a> }));

const MAKE = `m_${"a".repeat(32)}`;
const PANELS = { ...MAKER_PANELS, site: () => <div data-testid="site-editor-stub" /> };
const page = (path: string, title: string) => ({ path, title, file: `${path}.html` });
const THREE = [page("index", "Home"), page("programs", "Programs"), page("contact", "Contact")];
const TWO = THREE.slice(0, 2);
const views = (doc: ReturnType<typeof createCanvasDoc>) => listFrames(doc).filter((f) => typeof (f as { sitePage?: unknown }).sitePage === "string") as (FrameNode & { sitePage: string })[];
const becomeView = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)!.set("sitePage", "programs");
const lockFrame = (doc: Y.Doc, id: string) => doc.getMap<Y.Map<unknown>>("artboards").get(id)!.set("locked", true);

function siteWithViews(pages = THREE) {
  const doc = createCanvasDoc();
  const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0, makeId: MAKE }, LOCAL);
  const made = showSitePages(doc, owner, pages, LOCAL);
  return { doc, owner, view: made[0]!, views: made };
}
const siteState = (frameId: string, opts: { canvasId?: string; rev?: number; pages?: typeof THREE } = {}): SiteState =>
  ({ makeId: MAKE, title: "Gym", canvasId: opts.canvasId ?? "c1", frameId, rev: opts.rev ?? 2, pages: opts.pages ?? THREE, versions: [{ rev: 2, kind: "edit", fromRev: null }, { rev: 1, kind: "build", fromRev: null }], spec: null, lastExport: null }) as unknown as SiteState;

afterEach(() => { __resetAgentStores(); resetSiteUi(); });

describe("page views: build source, drops, and PNG export", () => {
  it("ignores page views as build sources, drops items beside them inside world bounds, and refuses PNG export", async () => {
    const { doc, owner, views: made } = siteWithViews();
    expect(siteFramesOf(doc, { id: MAKE, frameId: owner }).map((f) => f.frame.id)).toEqual([owner]);
    const frames = [
      { frame: frame("hero", 0, 450, { name: "Hero" }), children: [text("t1", "hero", 360, 90, 72, "Big title")] },
      { frame: frame("about", 1, 450, { name: "About us" }), children: [text("t4", "about", 720, 450, 48, "About")] },
    ];
    const viewFrame = { frame: frame("v", 0, 2000, { name: "Programs", makeId: MAKE, sitePage: "programs" } as never), children: [] };
    expect(siteSpecFromFrames({ title: "Studio", frames: [...frames, viewFrame] })).toEqual(siteSpecFromFrames({ title: "Studio", frames }));
    expect(() => siteSpecFromFrames({ title: "Studio", frames: [viewFrame] })).toThrow(/no site frames/);

    const v = getFrame(doc, made[0]!)!, o = getFrame(doc, owner)!;
    const t = frameDropTarget(doc, { x: v.left, y: v.top });
    expect(t && "beside" in t && t.beside.x > v.left + v.width / 2 && t.beside.y === v.top).toBe(true);
    expect(frameDropTarget(doc, { x: o.left, y: o.top })).toEqual({ frame: o, at: { x: o.left, y: o.top } });
    expect(frameDropTarget(doc, { x: -50_000, y: 0 })).toBeNull();

    const edgeDoc = createCanvasDoc();
    const edgeId = createFrame(edgeDoc, { makeType: "site", width: 1440, height: 900, x: WORLD_LIMIT - 730, y: 0, makeId: MAKE, sitePage: "programs" }, LOCAL);
    const ev = getFrame(edgeDoc, edgeId)!, et = frameDropTarget(edgeDoc, { x: ev.left, y: ev.top });
    expect(et && "beside" in et && et.beside.x + VIEW_DROP_OFFSET <= WORLD_LIMIT && et.beside.x - VIEW_DROP_OFFSET >= -WORLD_LIMIT && (et.beside.x < ev.left - ev.width / 2 || et.beside.x > ev.left + ev.width / 2)).toBe(true);

    let rendered = false;
    await expect(exportMake({} as never, { id: MAKE, canvasId: "c", frameId: owner, makeType: "site" } as Make, { format: "png", frameId: made[0]! } as never, "http://x", {
      makes: { get: () => null } as never, read: async () => ({ frame: v, children: [] }) as never, render: (async () => { rendered = true; throw new Error("rendered"); }) as never,
    })).rejects.toThrow(/page view/);
    expect(rendered).toBe(false);
  });
});

describe("page views: inspector, ensure(), and Google mode", () => {
  const host = (state: SiteState | null, children: ReactNode, google = false) => {
    vi.stubGlobal("fetch", async () => (state ? jsonRes(state) : jsonRes({}, 500)));
    const qc = makeQc();
    if (state) qc.setQueryData(siteKey(MAKE), state);
    const inner = <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    return google ? <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{inner}</AgentCapabilityProvider> : inner;
  };

  it("refuses ensure() without fetching, shows notice + Select site owner (never decoy/unverified/Google), and keeps owner panel", async () => {
    const fetches: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => (fetches.push(url), jsonRes({}, 500)));
    const { doc, owner, view } = siteWithViews(TWO);
    await expect(makeActionsApi.ensure("c1", getFrame(doc, view)!)).rejects.toThrow(MakeActionError);
    expect(fetches).toEqual([]);

    const decoy = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Decoy", x: 0, y: 3000, makeId: MAKE }, LOCAL);
    const focus = vi.fn();
    render(host(siteState(owner, { pages: TWO }), <MakerPanelHost canvasId="c1" doc={doc} selectedNodeIds={[view]} focusNodes={focus} panels={PANELS} />));
    expect(screen.queryByTestId("make-save")).toBeNull();
    expect(screen.queryByTestId("site-editor-stub")).toBeNull();
    expect(screen.getByTestId("site-page-view-notice").textContent).toMatch(/Programs/);
    expect(screen.getByTestId("site-page-view-notice").textContent).not.toMatch(/Decoy/);
    fireEvent.click(screen.getByRole("button", { name: "Select site owner" }));
    expect(focus).toHaveBeenCalledWith([owner]);
    expect(focus).not.toHaveBeenCalledWith([decoy]);

    cleanup();
    render(host(null, <MakerPanelHost canvasId="c1" doc={doc} selectedNodeIds={[view]} focusNodes={vi.fn()} panels={PANELS} />));
    expect(screen.queryByRole("button", { name: "Select site owner" })).toBeNull();
    cleanup();
    render(host(siteState(owner, { canvasId: "elsewhere", pages: TWO }), <MakerPanelHost canvasId="c1" doc={doc} selectedNodeIds={[view]} focusNodes={vi.fn()} panels={PANELS} />));
    expect(screen.queryByRole("button", { name: "Select site owner" })).toBeNull();
    cleanup();
    render(host(siteState(owner, { pages: TWO }), <MakerPanelHost canvasId="c1" doc={doc} selectedNodeIds={[view]} focusNodes={vi.fn()} panels={PANELS} />, true));
    expect(screen.queryByTestId("site-page-view-notice")).toBeNull();
    cleanup();
    render(host(null, <MakerPanelHost canvasId="c1" doc={doc} selectedNodeIds={[owner]} panels={PANELS} />));
    expect(screen.getByTestId("make-save")).toBeTruthy();
    expect(screen.getByTestId("site-editor-stub")).toBeTruthy();
  });

  it("ensure re-reads live frame after awaits when a peer turns it into a view", async () => {
    const draft = (frameId: string) => ({ id: MAKE, canvasId: "c1", frameId, makeType: "site", title: "Gym", rev: 1, spec: null, madeFrom: [], outputs: [], status: "draft", itemId: null, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" });
    const { doc, owner } = siteWithViews(TWO);
    const urls: string[] = [];
    render(<QueryClientProvider client={makeQc()}><MakerPanelHost canvasId="c1" doc={doc} selectedNodeIds={[owner]} panels={PANELS} /></QueryClientProvider>);
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith(`/api/makes/${MAKE}`)) { becomeView(doc, owner); return jsonRes({ make: draft(owner) }); }
      return jsonRes({}, 500);
    });
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-status").textContent).toMatch(/page view/));
    expect(urls.filter((u) => u.includes("/save") || u.includes("/export"))).toEqual([]);

    const doc2 = createCanvasDoc(), f2 = createFrame(doc2, { makeType: "site", presetId: "site-desktop", name: "New", x: 0, y: 0 }, LOCAL);
    vi.stubGlobal("fetch", async (url: string) => (url.endsWith("/api/makes") ? (becomeView(doc2, f2), jsonRes({ make: draft(f2) }, 201)) : jsonRes({}, 500)));
    await expect(makeActionsApi.ensure("c1", getFrame(doc2, f2)!, () => getFrame(doc2, f2))).rejects.toThrow(/page view/);
  });
});

const openMenu = (id: string) => fireEvent.click(screen.getByTestId(`site-bar-more-${id}`));

describe("page views: overlay Show all pages and view bar", () => {
  function setup({ pages = THREE, google = false, withOwner = true } = {}) {
    const doc = createCanvasDoc(), ownerId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const state = siteState(ownerId, { pages });
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(state)));
    const qc = makeQc(); qc.setQueryData(siteKey(MAKE), state);
    const select = vi.fn();
    const ui = (selected: string[], undo?: ReturnType<typeof createUndoManager>) => {
      const frames = listFrames(doc).filter((f) => withOwner || f.id !== ownerId) as FrameNode[];
      const inner = <QueryClientProvider client={qc}>{frames.map((f) => <div key={f.id} data-testid={`maker-frame-${f.id}`} tabIndex={-1} />)}<Overlay canvasId="c1" doc={doc} frames={frames} childrenOf={new Map()} selected={new Set(selected)} zoom={0.5} select={select} undo={undo} /></QueryClientProvider>;
      return google ? <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{inner}</AgentCapabilityProvider> : inner;
    };
    return { doc, ownerId, state, select, ui, qc };
  }

  it("Show all pages creates missing views in one isolated undo step, resets owner page, and refuses with toast when out of room", () => {
    const single = setup({ pages: [THREE[0]!] });
    render(single.ui([single.ownerId]));
    openMenu(single.ownerId);
    expect(screen.queryByTestId(`site-bar-show-pages-${single.ownerId}`)).toBeNull();
    cleanup();

    const s = setup(), undo = createUndoManager(s.doc);
    setFramePage(s.ownerId, "programs");
    setSiteSelection({ makeId: MAKE, rev: 2, page: "programs", stashId: "s1", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: s.ownerId });
    const { rerender } = render(s.ui([s.ownerId], undo));
    const before = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "Before", x: 0, y: 5000 }, LOCAL);
    openMenu(s.ownerId);
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    const after = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "After", x: 0, y: 8000 }, LOCAL);
    expect(views(s.doc).map((v) => [v.sitePage, v.name, v.makeId])).toEqual([["programs", "Programs", MAKE], ["contact", "Contact", MAKE]]);
    expect([getFramePage(s.ownerId), getSiteSelection()]).toEqual(["index", null]);
    rerender(s.ui([s.ownerId], undo));
    openMenu(s.ownerId);
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    expect(views(s.doc)).toHaveLength(2);
    act(() => undo.undo()); expect(getFrame(s.doc, after)).toBeFalsy(); expect(views(s.doc)).toHaveLength(2);
    act(() => undo.undo()); expect(views(s.doc)).toHaveLength(0); expect(getFrame(s.doc, before)).toBeTruthy();

    cleanup();
    const s2 = setup();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    s2.doc.getMap<Y.Map<unknown>>("artboards").get(s2.ownerId)!.set("top", WORLD_LIMIT - 100);
    render(s2.ui([s2.ownerId]));
    openMenu(s2.ownerId);
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s2.ownerId}`));
    expect(views(s2.doc)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/room/) });
  });

  it("view bar shows only Interact, Open full, and Select site owner; handles missing/bad owner, orphan, and Google mode", () => {
    const s = setup();
    showSitePages(s.doc, s.ownerId, THREE, LOCAL);
    const v = views(s.doc)[0]!;
    render(s.ui([v.id]));
    openMenu(v.id);
    expect(screen.getByTestId(`site-bar-open-${v.id}`).getAttribute("href")).toContain(`/makes/site/${MAKE}/2/programs.html`);
    for (const gone of ["build", "export", "page", "devices", "ask", "show-pages", "source", "built"]) expect(screen.queryByTestId(`site-bar-${gone}-${v.id}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`site-bar-select-owner-${v.id}`));
    expect(s.select).toHaveBeenCalledWith([s.ownerId]);
    fireEvent.click(screen.getByTestId(`site-bar-interact-${v.id}`));
    expect(getActivePreview()).toMatchObject({ frameId: v.id, page: "programs", rev: 2 });

    cleanup();
    s.qc.setQueryData(siteKey(MAKE), { ...s.state, frameId: v.id });
    render(s.ui([v.id]));
    openMenu(v.id);
    for (const gone of ["open", "export", "show-pages", "build", "unavailable"]) expect(screen.queryByTestId(`site-bar-${gone}-${v.id}`)).toBeNull();
    expect(screen.getByTestId(`site-bar-owner-gone-${v.id}`).textContent).toContain("Site owner unavailable");

    cleanup();
    const noOwn = setup({ withOwner: false });
    const vid = createFrame(noOwn.doc, { makeType: "site", presetId: "site-desktop", name: "Programs", x: 2000, y: 0, makeId: MAKE, sitePage: "programs" }, LOCAL);
    render(noOwn.ui([vid]));
    openMenu(vid);
    expect(screen.queryByTestId(`site-bar-interact-${vid}`)).toBeNull();
    expect(screen.getByTestId(`site-bar-owner-gone-${vid}`).textContent).toBe("Site owner unavailable");
    cleanup();
    const orphan = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 4000, y: 0, sitePage: "programs" }, LOCAL);
    render(s.ui([orphan]));
    expect(screen.queryByTestId(`site-bar-${orphan}`)).toBeNull();
    cleanup();
    const g = setup({ google: true });
    render(g.ui([g.ownerId]));
    expect(screen.queryByRole("toolbar")).toBeNull();
  });
});

describe("page views: selection recheck and Interact undo authority", () => {
  function canvas(ownerLocked = false) {
    const doc = createCanvasDoc(), ownerId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const viewId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Programs", x: 2000, y: 0, makeId: MAKE, sitePage: "programs" }, LOCAL);
    if (ownerLocked) lockFrame(doc, ownerId);
    return { doc, ownerId, viewId, state: (rev = 2, pages = TWO) => siteState(ownerId, { rev, pages }), frames: () => listFrames(doc) as FrameNode[] };
  }

  it("rechecks view picks by presentation rule and confirm() catches owner delete or page change", async () => {
    const pick = (c: ReturnType<typeof canvas>, p = "programs") => setSiteSelection({ makeId: MAKE, rev: 2, page: p, stashId: "s1", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: c.viewId });
    const check = (c: ReturnType<typeof canvas>, st = c.state()) => recheckSiteSelection({ canvasId: "c1", doc: c.doc, selectedNodeIds: () => [c.viewId], readState: async () => st })!;
    let c = canvas(); pick(c);
    let r = await check(c); expect(r.ok && r.confirm() === null).toBe(true);
    remove(c.doc, [c.ownerId], LOCAL); expect((await check(c)).ok).toBe(false);
    c = canvas(); pick(c); expect((await check(c, c.state(3))).ok).toBe(false);
    c = canvas(); pick(c); expect((await check(c, c.state(2, [TWO[0]!]))).ok).toBe(false);
    c = canvas(); pick(c, "index"); expect((await check(c)).ok).toBe(false);

    c = canvas(); pick(c); r = await check(c);
    remove(c.doc, [c.ownerId], LOCAL);
    expect(r.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelectionEntry()).toBeNull();
    c = canvas(); pick(c); r = await check(c);
    c.doc.getMap<Y.Map<unknown>>("artboards").get(c.viewId)!.set("sitePage", "index");
    expect(r.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
  });

  it("Interact from view records view pick and checks live owner lock and view status on undo", async () => {
    const mount = (c: ReturnType<typeof canvas>) => {
      const posts: string[] = [];
      vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => { if (init?.method === "POST") posts.push(String(url)); return new Promise<Response>(() => {}); }));
      const qc = makeQc(); qc.setQueryData(siteKey(MAKE), c.state());
      const frames = c.frames(), noop = () => undefined;
      render(<QueryClientProvider client={qc}><FrameLayer canvasId="c1" frames={frames} childrenOf={new Map()} selected={new Set([c.viewId])} zoom={0.5} view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }} editingId={null} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCommitText={noop} onCancelEdit={noop} /><Overlay canvasId="c1" doc={c.doc} frames={frames} childrenOf={new Map()} selected={new Set([c.viewId])} zoom={0.5} select={vi.fn()} /></QueryClientProvider>);
      fireEvent.click(screen.getByTestId(`site-bar-interact-${c.viewId}`));
      const el = screen.getByTestId(`maker-frame-site-${c.viewId}`) as HTMLIFrameElement;
      return { posts, send: (data: unknown) => act(() => void window.dispatchEvent(new MessageEvent("message", { source: el.contentWindow, data }))) };
    };
    const c1 = canvas(), m1 = mount(c1);
    m1.send({ type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null });
    expect(getSiteSelectionEntry()?.owner).toEqual({ surface: "canvas", canvasId: "c1", frameId: c1.viewId, makeId: MAKE, page: "programs", rev: 2 });
    m1.send({ type: "stash-site-key", key: "undo" });
    await waitFor(() => expect(m1.posts[0]).toContain(`/${MAKE}/site/versions`));

    __resetAgentStores(); resetSiteUi();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const c2 = canvas(), m2 = mount(c2);
    lockFrame(c2.doc, c2.ownerId);
    m2.send({ type: "stash-site-key", key: "undo" });
    await new Promise((r) => setTimeout(r, 15));
    expect(m2.posts).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/locked/i) });

    c2.doc.getMap<Y.Map<unknown>>("artboards").get(c2.viewId)!.delete("sitePage");
    m2.send({ type: "stash-site-key", key: "undo" });
    await new Promise((r) => setTimeout(r, 15));
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/owner unavailable/i) });
  });
});
