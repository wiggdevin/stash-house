import { LOCAL, createCanvasDoc, createFrame, getFrame, setFrameMake } from "@stash/doc";
import { SELECTION_SCRIPT } from "@stash/maker/site";
import type { SiteSpec, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Panel } from "@/maker/panels/site";
import { useSiteCommands } from "@/maker/site/controller";
import { Inspector } from "@/maker/site/Inspector";
import { outlineOf } from "@/maker/site/outline";
import { getSiteSelectionEntry, setSiteSelection } from "@/maker/site/selection-store";
import { contentRev, editsSinceBuild, SiteEditor, stepBackTarget } from "@/maker/site/SiteEditor";
import { siteKey } from "@/maker/site/useSite";
import { EMPTY_PLAN, HOME_PAGE, jsonRes, makeQc, resetSiteUi, siteStateOf, siteVer } from "./ui-helpers";

const MAKE = `m_${"a".repeat(32)}`;
const HTML = `<!doctype html><html><body><h1 data-stash-id="sh1">Hello there</h1><p data-stash-id="sp1">Body copy</p><img data-stash-id="si1" src="media/m-1.png" alt="Shoe"></body></html>`;
const SPEC: SiteSpec = { title: "Drop", lang: "en", mode: "static", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<h1>Hi</h1>" }] }] } as SiteSpec;
const ver = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}) =>
  siteVer(rev, { kind, note: kind === "build" ? "Built 1 page" : kind === "edit" ? "Edited 1 text" : "Restored rev 1", source: kind === "build" ? "canvas" : null, ...extra });
const st = (rev: number, versions: SiteVersion[], extra: Partial<SiteState> = {}) =>
  siteStateOf(MAKE, "f1", { title: "Spring drop", rev, pages: rev ? HOME_PAGE : [], versions, ...extra });

type Call = { url: string; method: string; body: unknown };
function mockFetch(handler: (c: Call) => { status?: number; body: unknown; text?: string }) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    const r = handler(call);
    return r.text !== undefined ? new Response(r.text, { status: 200, headers: { "content-type": "text/html" } }) : jsonRes(r.body, r.status ?? 200);
  }));
  return calls;
}
const posts = (calls: Call[], suffix: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
const wrap = (ui: ReactNode, qc = makeQc()) => render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
const openMenu = async () => { fireEvent.click(await screen.findByTestId("site-more")); return screen.getByTestId("site-more-menu"); };
const stubDom = () => vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
const pickMsg = (stashId: string, tag: string, text: string) => ({ type: "stash-site-select", stashId, rect: { x: 0, y: 0, width: 1, height: 1 }, text, tag, editable: true, href: null, alt: null });

beforeAll(() => {
  stubDom();
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => { vi.useRealTimers(); resetSiteUi(); stubDom(); });

describe("SiteEditor", () => {
  it("keeps the selected mode visible when another tab changed the plan", async () => {
    mockFetch((c) => c.method === "PUT" ? { status: 409, body: { error: "The plan changed in another tab. Copy your edits before reloading." } } : c.url.endsWith("/site/plan") ? { body: { plan: EMPTY_PLAN } } : { body: st(0, []) });
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    const scroll = await screen.findByTestId("site-plan-mode-scroll");
    fireEvent.click(scroll);
    expect((await screen.findByTestId("site-plan-error")).textContent).toContain("The plan changed in another tab.");
    expect(scroll.getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("site-build-first") as HTMLButtonElement).disabled).toBe(true);
  });

  it("waits for the selected mode to be saved before building from frames", async () => {
    const plan = { ...EMPTY_PLAN };
    let finishPut!: () => void, modeAtBuild: unknown;
    const put = new Promise<void>((r) => { finishPut = r; });
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/site/plan")) {
        if (init?.method === "PUT") { await put; plan.mode = JSON.parse(String(init.body)).mode; }
        return Response.json({ plan });
      }
      if (url.endsWith("/site/build")) { modeAtBuild = plan.mode; return Response.json({ state: st(1, [ver(1, "build")]), version: ver(1, "build") }); }
      return url.endsWith(".html") ? new Response(HTML) : Response.json(st(0, []));
    });
    vi.stubGlobal("fetch", fetch);
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-plan-mode-scroll"));
    const build = screen.getByTestId("site-build-first") as HTMLButtonElement;
    await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
    expect(build.disabled).toBe(true);
    await act(async () => finishPut());
    expect(build.disabled).toBe(false);
    fireEvent.click(build);
    await waitFor(() => expect(modeAtBuild).toBe("scroll"));
  });

  it("constrains a long unbroken page title and keeps its accessible name", async () => {
    const title = "A".repeat(120);
    const current = { ...st(1, [ver(1, "build")]), pages: [...HOME_PAGE, { path: "about", title, file: "about.html" }] };
    mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: current }));
    wrap(<div style={{ width: 390 }}><SiteEditor makeId={MAKE} variant="panel" /></div>);
    const page = await screen.findByRole("button", { name: title });
    expect(page.className).toContain("max-w-60");
    expect(page.querySelector(".truncate")?.textContent).toBe(title);
  });

  it("shows the empty state and builds from frames", async () => {
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: st(1, [ver(1, "build")]), version: ver(1, "build") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: st(0, []) }));
    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    fireEvent.click(await screen.findByTestId("site-build-first"));
    await screen.findByTestId("site-preview-host");
    expect(calls.find((c) => c.url.endsWith("/site/build"))!.body).toEqual({ source: "canvas", expectRev: 0 });
    const frame = await screen.findByTitle(/Home/);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe(`/makes/site/${MAKE}/1/index.html`);
    expect(screen.getByTestId("site-status").textContent).toContain("Version 1");
  });

  it("keeps the canvas Site panel compact without duplicate preview or outline, collapses Plan & Versions, and lets Cmd+Z bubble to the canvas", async () => {
    const now = st(2, [ver(2, "edit"), ver(1, "build")]);
    const calls = mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    wrap(<SiteEditor makeId={MAKE} variant="panel" workspaceHref={`/makes/site/${MAKE}`} hideHeader />);
    await screen.findByTestId("site-panel-body");
    expect(screen.queryByTestId("site-preview-host")).toBeNull();
    expect(screen.queryByTestId("site-outline")).toBeNull();
    expect(screen.queryByTestId("site-panel-close")).toBeNull();
    const openWs = screen.getByTestId("site-open-workspace");
    expect(screen.getByTestId("site-toolbar").contains(openWs)).toBe(true);
    expect(openWs.getAttribute("href")).toBe(`/makes/site/${MAKE}`);
    expect((screen.getByTestId("site-panel-plan") as HTMLDetailsElement).open).toBe(false);
    expect((screen.getByTestId("site-panel-versions") as HTMLDetailsElement).open).toBe(false);
    fireEvent.keyDown(screen.getByTestId("site-panel-body"), { key: "z", metaKey: true });
    document.removeEventListener("keydown", outer);
    expect(outer).toHaveBeenCalledTimes(1);
    expect(posts(calls, "/site/versions")).toHaveLength(0);
  });

  it("selects from the element list, applies an edit, and Escape returns focus to the preview host", async () => {
    const after = st(2, [ver(2, "edit"), ver(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: after, version: after.versions[0] } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: st(1, [ver(1, "build")]) }));
    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    fireEvent.click(await screen.findByTestId("site-side-tab-details"));
    fireEvent.click(await screen.findByTestId("site-outline-sh1"));
    const text = screen.getByTestId("site-inspector-text") as HTMLTextAreaElement;
    expect(text.value).toBe("Hello there");
    fireEvent.change(text, { target: { value: "New headline" } });
    fireEvent.click(screen.getByTestId("site-inspector-apply"));
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/site/edit"))?.body).toEqual({ rev: 1, edits: [{ op: "text", page: "index", stashId: "sh1", text: "New headline" }] }));
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 2"));
    fireEvent.keyDown(screen.getByTestId("site-inspector-text"), { key: "Escape" });
    expect(screen.queryByTestId("site-inspector")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("site-preview-host"));
  });

  it("drops a pick made while an edit was in flight instead of giving it the edited text", async () => {
    const before = st(1, [ver(1, "build")]), after = st(2, [ver(2, "edit"), ver(1, "build")]);
    let release!: () => void, edited = false;
    const held = new Promise<void>((r) => (release = r));
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(".html")) return new Response(HTML, { status: 200, headers: { "content-type": "text/html" } });
      if (init?.method === "POST") { await held; edited = true; return jsonRes({ state: after, version: after.versions[0] }); }
      return jsonRes(edited ? after : before);
    }));
    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    fireEvent.click(await screen.findByTestId("site-side-tab-details"));
    const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
    const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
    post(pickMsg("sh1", "h1", "Hello there"));
    fireEvent.change(await screen.findByTestId("site-inspector-text"), { target: { value: "New headline" } });
    fireEvent.click(screen.getByTestId("site-inspector-apply"));
    post(pickMsg("sp1", "p", "Body copy"));
    expect((screen.getByTestId("site-inspector-text") as HTMLTextAreaElement).value).toBe("Body copy");
    await act(async () => release());
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 2"));
    expect((screen.queryByTestId("site-inspector-text") as HTMLTextAreaElement | null)?.value).not.toBe("New headline");
    expect(getSiteSelectionEntry()?.selection.text).not.toBe("New headline");
    await waitFor(() => expect(screen.queryByTestId("site-inspector")).toBeNull());
  });

  it("steps back with Cmd+Z outside fields, and asks before a rebuild replaces edits", async () => {
    const now = st(2, [ver(2, "edit"), ver(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: st(3, [ver(3, "restore"), ...now.versions]), version: ver(3, "restore") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    await openMenu();
    const build = screen.getByTestId("site-build");
    expect(editsSinceBuild(now)).toBe(1);
    fireEvent.click(build);
    expect(screen.getByTestId("site-more-menu").contains(build)).toBe(true);
    expect(build.textContent).toContain("Replace 1 edit?");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.keyDown(build, { key: "Escape" });
    expect(screen.queryByTestId("site-more-menu")).toBeNull();
    await openMenu();
    expect(screen.getByTestId("site-build").textContent).toContain("Build again");
    expect(screen.getByTestId("site-replace").textContent).toContain("Replace from canvas");
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    fireEvent.keyDown(screen.getByTestId("site-preview-host"), { key: "z", metaKey: true });
    document.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled();
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/site/versions"))?.body).toEqual({ rev: 2, restoreRev: 1 }));
  });

  it("keeps every other action in More, and Escape there cancels the question without closing the panel or the selection", async () => {
    const now = st(2, [ver(2, "edit"), ver(1, "build")]), onClose = vi.fn();
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: st(3, [ver(3, "build"), ...now.versions]), version: ver(3, "build") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    wrap(<SiteEditor makeId={MAKE} variant="page" onClose={onClose} />);
    fireEvent.click(await screen.findByTestId("site-side-tab-details"));
    fireEvent.click(await screen.findByTestId("site-outline-sh1"));
    const more = screen.getByTestId("site-more");
    expect(screen.getByTestId("site-step-back").getAttribute("aria-keyshortcuts")).toBe("Meta+Z Control+Z");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    const menu = await openMenu();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    for (const id of ["site-build", "site-replace", "site-open-preview"]) expect(menu.contains(screen.getByTestId(id))).toBe(true);
    const link = screen.getByTestId("site-open-preview");
    expect([link.getAttribute("href"), link.getAttribute("target"), link.textContent]).toEqual([`/makes/site/${MAKE}/2/index.html`, "_blank", "Open preview in a new tab"]);
    expect(document.activeElement).toBe(screen.getByTestId("site-build"));

    fireEvent.click(screen.getByTestId("site-replace"));
    expect(screen.getByTestId("site-replace").textContent).toBe("Replace 1 edit?");
    fireEvent.keyDown(screen.getByTestId("site-replace"), { key: "Escape" });
    expect(screen.queryByTestId("site-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("site-inspector")).toBeTruthy();

    await openMenu();
    expect(screen.getByTestId("site-replace").textContent).toBe("Replace from canvas");
    fireEvent.click(screen.getByTestId("site-replace"));
    await act(async () => { await new Promise((done) => setTimeout(done, 450)); });
    fireEvent.click(screen.getByTestId("site-replace"));
    expect(screen.queryByTestId("site-more-menu")).toBeNull();
    expect(document.activeElement).toBe(more);
    await waitFor(() => expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "canvas", expectRev: 2 }]));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes More and drops its question on a press or a focus move elsewhere, even where the panel stops pointer events", async () => {
    const now = st(2, [ver(2, "edit"), ver(1, "build")]), calls = mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    wrap(<div ref={(el) => el?.addEventListener("pointerdown", (e) => e.stopPropagation())}><SiteEditor makeId={MAKE} variant="panel" /></div>);
    const leave = [() => fireEvent.pointerDown(screen.getByTestId("site-status")), () => act(() => screen.getByTestId("site-export").focus())];
    for (const go of leave) {
      await openMenu();
      fireEvent.pointerDown(screen.getByTestId("site-replace"));
      fireEvent.click(screen.getByTestId("site-replace"));
      expect(screen.getByTestId("site-replace").textContent).toBe("Replace 1 edit?");
      go();
      expect(screen.queryByTestId("site-more-menu")).toBeNull();
      await openMenu();
      expect(screen.getByTestId("site-replace").textContent).toBe("Replace from canvas");
      fireEvent.click(screen.getByTestId("site-more"));
    }
    expect(posts(calls, "/site/build")).toHaveLength(0);
  });

  it("explains a conflict and a missing site, and shows export folder", async () => {
    mockFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "The site changed since you loaded it", rev: 3 } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: st(1, [ver(1, "build")]) }));
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-export"));
    expect((await screen.findByTestId("site-error")).textContent).toContain("The site changed");
    cleanup();
    mockFetch(() => ({ status: 404, body: { error: "make not found" } }));
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    expect((await screen.findByTestId("site-load-error")).textContent).toContain("no longer exists");
    expect(screen.queryByTestId("site-retry")).toBeNull();
    cleanup();
    mockFetch((c) => c.url.endsWith("/export") ? { body: { rev: 1, folder: "/tmp/x/export/site-r1", files: ["index.html", "styles.css"], bytes: 4096 } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: st(1, [ver(1, "build")]) });
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-export"));
    const card = await screen.findByTestId("site-export-result");
    expect(card.textContent).toContain("2 files");
    expect(card.textContent).toContain("/tmp/x/export/site-r1");
  });
});

describe("step back, preview keys, and panel selection", () => {
  it("walks back through edits instead of toggling between the last two versions", () => {
    const v = [ver(3, "edit"), ver(2, "edit"), ver(1, "build")];
    expect(stepBackTarget(st(3, v))).toBe(2);
    const s4 = st(4, [ver(4, "restore", { fromRev: 2 }), ...v]);
    expect([contentRev(s4, 4), stepBackTarget(s4), editsSinceBuild(s4)]).toEqual([2, 1, 1]);
    const s5 = st(5, [ver(5, "restore", { fromRev: 1 }), ...s4.versions]);
    expect([stepBackTarget(s5), editsSinceBuild(s5)]).toEqual([null, 0]);
  });

  it("takes Escape and Cmd+Z from preview and coordinates panel vs canvas picks", async () => {
    const now = st(2, [ver(2, "edit"), ver(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: st(3, [ver(3, "restore", { fromRev: 1 }), ...now.versions]), version: ver(3, "restore") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    const onClose = vi.fn();
    const view = wrap(<SiteEditor makeId={MAKE} variant="page" onClose={onClose} />);
    fireEvent.click(await screen.findByTestId("site-side-tab-details"));
    const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
    const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
    post(pickMsg("sh1", "h1", "Hello there"));
    expect(await screen.findByTestId("site-inspector")).toBeTruthy();
    expect(getSiteSelectionEntry()?.owner.surface).toBe("panel");
    post({ type: "stash-site-key", key: "zoom-exit" });
    expect(screen.getByTestId("site-inspector")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    post({ type: "stash-site-key", key: "Escape" });
    expect(screen.queryByTestId("site-inspector")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("site-preview-host"));
    post({ type: "stash-site-key", key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    post({ type: "stash-site-key", key: "undo" });
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/site/versions"))?.body).toEqual({ rev: 2, restoreRev: 1 }));
    post({ type: "stash-site-key", key: "rm -rf" });
  });

  it("coordinates panel and canvas picks and keeps canvas pick on unmount", async () => {
    const now = st(2, [ver(2, "edit"), ver(1, "build")]);
    mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    const view = wrap(<SiteEditor makeId={MAKE} variant="page" />);
    fireEvent.click(await screen.findByTestId("site-side-tab-details"));
    const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
    const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
    post(pickMsg("sh1", "h1", "Hello there"));
    await screen.findByTestId("site-inspector");
    const canvasPick = { makeId: MAKE, rev: 2, page: "index", stashId: "sp1", tag: "p", text: "Body copy" };
    act(() => setSiteSelection(canvasPick, { surface: "canvas", canvasId: "c1", frameId: "f1" }));
    await waitFor(() => expect(screen.queryByTestId("site-inspector")).toBeNull());
    expect(getSiteSelectionEntry()?.owner.surface).toBe("canvas");
    post(pickMsg("sh1", "h1", "Hello there"));
    await waitFor(() => expect(getSiteSelectionEntry()?.owner.surface).toBe("panel"));
    act(() => setSiteSelection(canvasPick, { surface: "canvas", canvasId: "c1", frameId: "f1" }));
    view.unmount();
    expect(getSiteSelectionEntry()?.selection.stashId).toBe("sp1");
  });
});

describe("site panel", () => {
  it("handles 501 start failure, hotkey/pointer boundary, make swap, and start-to-collapse flow", async () => {
    const doc = createCanvasDoc(), id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL), P = Panel!;
    mockFetch(() => ({ status: 501, body: { error: "" } }));
    const outer = { down: vi.fn(), wheel: vi.fn() };
    wrap(<div onPointerDown={outer.down} onWheel={outer.wheel}><P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} /></div>);
    expect(screen.getByTestId("site-panel").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("site-start"));
    fireEvent.wheel(screen.getByTestId("site-start"));
    expect(outer.down).not.toHaveBeenCalled();
    expect(outer.wheel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("site-start"));
    expect((await screen.findByTestId("site-start-error")).textContent).toContain("not available");
    expect(getFrame(doc, id)!.makeId).toBeNull();
    cleanup();

    mockFetch((c) => c.url === "/api/makes"
      ? { body: { make: { id: MAKE, canvasId: "c1", frameId: id, makeType: "site", title: "Site", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } }
      : { body: st(0, []) });
    const { rerender } = wrap(<P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />);
    await act(async () => fireEvent.click(screen.getByTestId("site-start")));
    await waitFor(() => expect(getFrame(doc, id)!.makeId).toBe(MAKE));
    rerender(<QueryClientProvider client={new QueryClient()}><P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} /></QueryClientProvider>);
    await screen.findByTestId("site-empty");
    fireEvent.keyDown(screen.getByTestId("site-editor"), { key: "Escape" });
    expect(document.activeElement).toBe(await screen.findByTestId("site-panel-open"));
    cleanup();

    const MAKE2 = `m_${"b".repeat(32)}`;
    const of = (makeId: string) => ({ ...st(2, [ver(2, "edit"), ver(1, "build")]), makeId, frameId: id });
    mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: of(c.url.includes(MAKE2) ? MAKE2 : MAKE) }));
    const qc = makeQc();
    qc.setQueryData(siteKey(MAKE2), of(MAKE2));
    const ui = () => <QueryClientProvider client={qc}><P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} /></QueryClientProvider>;
    const view = render(ui());
    expect(screen.getByTestId("site-panel").hasAttribute("data-canvas-undo")).toBe(true);
    expect((await screen.findByTestId("site-open-workspace")).getAttribute("href")).toBe(`/makes/site/${MAKE}`);
    setFrameMake(doc, id, MAKE2, LOCAL);
    view.rerender(ui());
    await waitFor(() => expect(screen.getByTestId("site-open-workspace").getAttribute("href")).toBe(`/makes/site/${MAKE2}`));
    expect(screen.queryByTestId("site-inspector")).toBeNull();
    expect(getSiteSelectionEntry()).toBeNull();
  });
});

describe("S3b-1 actions, needs_rebuild, and unknown edit count", () => {
  const SYNCED = st(3, [ver(3, "section", { specSync: true }), ver(2, "edit", { specSync: true }), ver(1, "build", { specSync: true })], { spec: SPEC });
  const built = (rev: number) => ({ body: { state: st(rev, [ver(rev, "build", { specSync: true }), ...SYNCED.versions], { spec: SPEC }), version: ver(rev, "build", { specSync: true }) } });
  const setup = (seed: SiteState) => {
    const qc = makeQc();
    qc.setQueryData(siteKey(seed.makeId), seed);
    return { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider> };
  };

  it("Build again on specSync runs immediately; non-specSync asks; Replace from canvas asks with count and isolates confirmations", async () => {
    expect(editsSinceBuild(SYNCED)).toBe(2);
    let calls = mockFetch((c) => (c.method === "POST" ? built(4) : { body: SYNCED }));
    let bar = renderHook(() => useSiteCommands(MAKE), setup(SYNCED));
    await act(async () => void (await bar.result.current.press(3)));
    expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "spec", spec: SPEC, expectRev: 3 }]);

    const legacy = st(2, [ver(2, "edit"), ver(1, "build")], { spec: SPEC });
    calls = mockFetch(() => ({ body: legacy }));
    bar = renderHook(() => useSiteCommands(MAKE), setup(legacy));
    let out: unknown;
    await act(async () => void (out = await bar.result.current.press(2)));
    expect(out).toBe("confirm");
    expect(bar.result.current).toMatchObject({ confirm: 1, confirmFor: "again" });
    expect(posts(calls, "/site/build")).toHaveLength(0);

    vi.useFakeTimers();
    calls = mockFetch((c) => (c.method === "POST" ? built(4) : { body: SYNCED }));
    bar = renderHook(() => useSiteCommands(MAKE), setup(SYNCED));
    await act(async () => void (out = await bar.result.current.press(3, undefined, "replace")));
    expect(out).toBe("confirm");
    expect(bar.result.current).toMatchObject({ confirm: 2, confirmFor: "replace" });
    act(() => vi.advanceTimersByTime(500));
    await act(async () => void (await bar.result.current.press(3, undefined, "replace")));
    expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "canvas", expectRev: 3 }]);

    calls = mockFetch((c) => (c.method === "POST" ? built(4) : { body: SYNCED }));
    bar = renderHook(() => useSiteCommands(MAKE), setup(SYNCED));
    await act(async () => void (await bar.result.current.press(3, undefined, "replace")));
    act(() => vi.advanceTimersByTime(500));
    await act(async () => void (await bar.result.current.press(3)));
    expect(posts(calls, "/site/build").map((c) => (c.body as { source: string }).source)).toEqual(["spec"]);
    expect(bar.result.current.confirmFor).toBeNull();
  });

  it("409 needs_rebuild shows one rebuild action without refresh; unknown history asks without a number", async () => {
    const calls = mockFetch((c) => c.url.endsWith("/site/edit")
      ? { status: 409, body: { error: "This version cannot be edited in place: …", code: "needs_rebuild", state: "This version cannot be edited in place", action: "Rebuild from the stored description" } }
      : c.method === "POST" ? built(4) : c.url.endsWith(".html") ? { body: null, text: '<h1 data-stash-id="s1">Hi</h1>' } : { body: SYNCED });
    const s = setup(SYNCED);
    const bar = renderHook(() => useSiteCommands(MAKE), s);
    await act(async () => void (await bar.result.current.run({ kind: "edit", edits: [{ op: "text", page: "index", stashId: "s1", text: "x" }] })));
    expect(bar.result.current.needsRebuild).toBe(true);
    expect(calls.filter((c) => c.method === "GET" && c.url.endsWith("/site"))).toHaveLength(0);
    render(<SiteEditor makeId={MAKE} variant="panel" />, s);
    const box = await screen.findByTestId("site-needs-rebuild");
    expect(box.textContent).toContain("This version cannot be edited in place");
    expect(box.querySelectorAll("button[data-testid='site-needs-rebuild-action']")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("site-needs-rebuild-action"));
    await waitFor(() => expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "spec", spec: SPEC, expectRev: 3 }]));
    await waitFor(() => expect(screen.queryByTestId("site-needs-rebuild")).toBeNull());
    cleanup();

    const listed = st(202, Array.from({ length: 200 }, (_, k) => 202 - k).map((rev) => (rev > 200 ? ver(rev, "restore", { fromRev: 2, specSync: true }) : ver(rev, "build", { specSync: true }))), { spec: SPEC });
    expect(editsSinceBuild(listed)).toBeNull();
    const calls2 = mockFetch(() => ({ body: listed }));
    render(<SiteEditor makeId={MAKE} variant="panel" />, setup(listed));
    await openMenu();
    fireEvent.click(screen.getByTestId("site-replace"));
    await waitFor(() => expect(screen.getByTestId("site-replace").textContent).toBe("Replace the edits?"));
    expect(posts(calls2, "/site/build")).toHaveLength(0);
  });
});

describe("outlineOf and long text past 5,000 characters", () => {
  it("skips scroll posters, marks >5000 char text read-only in outline, selection script, and inspector", () => {
    expect(outlineOf(`<main><h1 data-stash-id="s0001">A drive</h1><img data-stash-id="s0007" class="sc-stage__poster" src="a.jpg" alt=""><img data-stash-id="s000m" src="b.jpg" alt="Bars"><img data-stash-id="s000n" src="c.jpg"></main>`).map((r) => r.stashId)).toEqual(["s0001", "s000m", "s000n"]);
    const body = `<main><p data-stash-id="s1">${"a".repeat(6000)}</p><p data-stash-id="s2">${"b".repeat(5000)}</p></main>`;
    const rows = outlineOf(`<!doctype html><html><body>${body}</body></html>`);
    expect(rows.find((r) => r.stashId === "s1")).toMatchObject({ editable: false });
    expect(rows.find((r) => r.stashId === "s2")).toMatchObject({ editable: true });
    const click = (id: string) => {
      const doc = document.implementation.createHTMLDocument("p");
      doc.body.outerHTML = `<body>${body}</body>`;
      const posted: Record<string, unknown>[] = [];
      new Function("window", "document", SELECTION_SCRIPT)({ parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) }, addEventListener: () => {} }, doc);
      doc.querySelector(`[data-stash-id="${id}"]`)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return posted.at(-1)!;
    };
    expect(click("s1")).toMatchObject({ stashId: "s1", editable: false });
    expect(click("s2")).toMatchObject({ stashId: "s2", editable: true });
    render(<Inspector selection={rows.find((r) => r.stashId === "s1")!} page="index" busy={false} onApply={() => {}} onClear={() => {}} />);
    expect(screen.queryByTestId("site-inspector-text")).toBeNull();
    expect(screen.getByTestId("site-inspector").textContent).toContain("longer than 5,000 characters");
  });

  it("supports click-and-drag region selection across sections in the preview and shows a plain-language chip in SiteChat", async () => {
    const doc = document.implementation.createHTMLDocument("drag");
    doc.body.outerHTML = `<body><main><section data-stash-section="hero"><img data-stash-id="s1" src="a.jpg" alt="Tiger"></section><section data-stash-section="how-it-works"><h2 data-stash-id="s2">How it works</h2></section></main></body>`;
    const rectOf = (y: number, h: number) => () => ({ x: 0, y, top: y, left: 0, width: 390, height: h, right: 390, bottom: y + h, toJSON: () => ({}) } as DOMRect);
    doc.querySelector('[data-stash-section="hero"]')!.getBoundingClientRect = rectOf(0, 300);
    doc.querySelector('[data-stash-id="s1"]')!.getBoundingClientRect = rectOf(40, 240);
    doc.querySelector('[data-stash-section="how-it-works"]')!.getBoundingClientRect = rectOf(300, 300);
    doc.querySelector('[data-stash-id="s2"]')!.getBoundingClientRect = rectOf(330, 50);
    const posted: Record<string, unknown>[] = [];
    new Function("window", "document", SELECTION_SCRIPT)({
      parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) },
      innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 120,
      addEventListener: () => {},
    }, doc);
    const pe = (type: string, x: number, y: number) => Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }), { pointerId: 1 });
    doc.dispatchEvent(pe("pointerdown", 20, 250));
    doc.dispatchEvent(pe("pointermove", 360, 370));
    doc.dispatchEvent(pe("pointerup", 360, 370));
    const regionMsg = posted.at(-1)!;
    expect(regionMsg).toMatchObject({
      type: "stash-site-region",
      rect: { x: 20, y: 370, width: 340, height: 120 },
      viewport: { width: 390, height: 844, scrollY: 120 },
      sections: ["hero", "how-it-works"],
    });
    expect((regionMsg.elements as { stashId: string }[]).map((e) => e.stashId)).toEqual(expect.arrayContaining(["s1", "s2"]));

    const now = st(2, [ver(2, "edit"), ver(1, "build")]);
    mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : c.url.includes("/api/agent/") ? { body: { conversations: [], models: [] } } : { body: now }));
    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    expect(await screen.findByTestId("site-workspace-header")).toBeTruthy();
    expect(await screen.findByTestId("site-chat")).toBeTruthy();
    fireEvent.click(screen.getByTestId("site-device-tab-phone"));
    const frame = (await screen.findByTitle(/Phone preview/)) as HTMLIFrameElement;
    act(() => window.dispatchEvent(new MessageEvent("message", { data: regionMsg, source: frame.contentWindow })));
    const chip = await screen.findByTestId("site-chat-selection");
    expect(chip.textContent).toContain("Phone · Hero → How it works");
    expect(chip.textContent).not.toContain("<div>");
    expect(getSiteSelectionEntry()?.selection).toMatchObject({
      makeId: MAKE, rev: 2, page: "index", device: "phone", tag: "region",
      region: { sections: ["hero", "how-it-works"], viewportWidth: 390, viewportHeight: 844, scrollY: 120 },
    });
    fireEvent.click(screen.getByTestId("site-chat-selection-clear"));
    expect(screen.queryByTestId("site-chat-selection")).toBeNull();
  });

  it("caps region drags to 20 sections, clears pick on page switch, preserves chat draft across tabs, and keeps newer picks on stale chat replies", async () => {
    const { SitePreviewRegionMessageSchema } = await import("@stash/schema");
    const doc = document.implementation.createHTMLDocument("many");
    const sectionsHtml = Array.from({ length: 24 }, (_, i) => `<section data-stash-section="sec-${i}"><p data-stash-id="s${i}">Block ${i}</p></section>`).join("");
    doc.body.outerHTML = `<body><main>${sectionsHtml}</main></body>`;
    doc.querySelectorAll("section, p").forEach((el, idx) => {
      el.getBoundingClientRect = () => ({ x: 0, y: idx * 10, top: idx * 10, left: 0, width: 390, height: 10, right: 390, bottom: idx * 10 + 10, toJSON: () => ({}) } as DOMRect);
    });
    const posted: Record<string, unknown>[] = [];
    new Function("window", "document", SELECTION_SCRIPT)({
      parent: { postMessage: (m: Record<string, unknown>) => posted.push(m) },
      innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
      addEventListener: () => {},
    }, doc);
    const pe = (type: string, x: number, y: number) => Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }), { pointerId: 1 });
    doc.dispatchEvent(pe("pointerdown", 10, 0));
    doc.dispatchEvent(pe("pointermove", 380, 600));
    doc.dispatchEvent(pe("pointerup", 380, 600));
    const parsed = SitePreviewRegionMessageSchema.safeParse(posted.at(-1));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.sections).toHaveLength(20);

    // Page switch clears picked target; Chat/Details tablist supports keyboard navigation and keeps unsent draft
    let finishChat!: () => void;
    const chatHeld = new Promise<void>((r) => { finishChat = r; });
    const twoPageState = st(2, [ver(2, "edit"), ver(1, "build")], {
      pages: [...HOME_PAGE, { path: "about", title: "About", file: "about.html" }],
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith(".html")) return new Response(HTML, { status: 200, headers: { "content-type": "text/html" } });
      if (url.includes("/api/agent/chat") && init?.method === "POST") {
        await chatHeld;
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(JSON.stringify({ type: "done", conversationId: "conv-1", answer: "Updated" }) + "\n"));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "application/x-ndjson" } });
      }
      if (url.includes("/api/agent/")) return jsonRes({ conversations: [], models: [] });
      return jsonRes(twoPageState);
    }));

    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    const chatTab = await screen.findByTestId("site-side-tab-chat");
    const detailsTab = screen.getByTestId("site-side-tab-details");
    expect([chatTab.tabIndex, detailsTab.tabIndex]).toEqual([0, -1]);
    expect(document.getElementById(chatTab.getAttribute("aria-controls")!)?.getAttribute("role")).toBe("tabpanel");
    expect(document.getElementById(detailsTab.getAttribute("aria-controls")!)?.getAttribute("role")).toBe("tabpanel");

    const composer = await screen.findByTestId("agent-composer") as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: "Soften the maroon seam" } });
    chatTab.focus();
    fireEvent.keyDown(chatTab, { key: "ArrowRight" });
    expect([document.activeElement, detailsTab.getAttribute("aria-selected"), detailsTab.tabIndex, chatTab.tabIndex]).toEqual([detailsTab, "true", 0, -1]);
    fireEvent.keyDown(detailsTab, { key: "Home" });
    expect([document.activeElement, chatTab.getAttribute("aria-selected")]).toEqual([chatTab, "true"]);
    expect((screen.getByTestId("agent-composer") as HTMLTextAreaElement).value).toBe("Soften the maroon seam");

    // Pick element A on Home, send chat, then pick element B before chat finishes -> B survives and focus is not stolen to preview host
    fireEvent.click(screen.getByTestId("site-device-tab-desktop"));
    const frame = (await screen.findByTitle(/Desktop preview/)) as HTMLIFrameElement;
    act(() => window.dispatchEvent(new MessageEvent("message", { data: pickMsg("sh1", "h1", "Hello there"), source: frame.contentWindow })));
    expect((await screen.findByTestId("site-chat-selection")).textContent).toContain("Hello there");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    act(() => window.dispatchEvent(new MessageEvent("message", { data: pickMsg("sp1", "p", "Body copy"), source: frame.contentWindow })));
    expect((await screen.findByTestId("site-chat-selection")).textContent).toContain("Body copy");
    composer.focus();
    await act(async () => finishChat());
    await waitFor(() => expect(screen.getByTestId("site-chat-selection").textContent).toContain("Body copy"));
    expect(document.activeElement).not.toBe(screen.getByTestId("site-preview-host"));

    // Switching pages clears the active pick
    fireEvent.click(screen.getByTestId("site-page-about"));
    await waitFor(() => expect(screen.queryByTestId("site-chat-selection")).toBeNull());
    expect(getSiteSelectionEntry()).toBeNull();
  });
});
