/** Site maker editor and panel (Maker-D): states, sandboxed preview, keyboard, step back, rebuild confirm, export. */
import { LOCAL, createCanvasDoc, createFrame, getFrame, setFrameMake } from "@stash/doc";
import type { SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { contentRev, editsSinceBuild, SiteEditor, stepBackTarget } from "@/maker/site/SiteEditor";
import { Panel } from "@/maker/panels/site";
import { getSiteSelectionEntry, setSiteSelection } from "@/maker/site/selection-store";
import { siteKey } from "@/maker/site/useSite";

const MAKE = `m_${"a".repeat(32)}`;
const PAGE = { path: "index", title: "Home", file: "index.html" };
const HTML = `<!doctype html><html><body><h1 data-stash-id="sh1">Hello there</h1><p data-stash-id="sp1">Body copy</p><img data-stash-id="si1" src="media/m-1.png" alt="Shoe"></body></html>`;

const version = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}): SiteVersion => ({
  rev,
  kind,
  createdAt: new Date(Date.now() - rev * 60_000).toISOString(),
  note: kind === "build" ? "Built 1 page" : kind === "edit" ? "Edited 1 text" : "Restored rev 1",
  pages: [PAGE],
  bytes: 1000,
  fromRev: null,
  warnings: [],
  source: kind === "build" ? "canvas" : null,
  ...extra,
});
const state = (rev: number, versions: SiteVersion[]): SiteState => ({ makeId: MAKE, title: "Spring drop", canvasId: "c1", frameId: "f1", rev, pages: rev ? [PAGE] : [], versions, spec: null, lastExport: null });

type Call = { url: string; method: string; body: unknown };
function mockFetch(handler: (c: Call) => { status?: number; body: unknown; text?: string }) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      const r = handler(call);
      if (r.text !== undefined) return new Response(r.text, { status: 200, headers: { "content-type": "text/html" } });
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
    }),
  );
  return calls;
}

function wrap(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

beforeAll(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
  window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

describe("SiteEditor", () => {
  it("keeps the selected mode visible when another tab changed the plan", async () => {
    mockFetch((call) => {
      if (call.method === "PUT") return { status: 409, body: { error: "The plan changed in another tab. Copy your edits before reloading." } };
      if (call.url.endsWith("/site/plan")) return { body: { plan: { sections: [], palette: null, fontItemIds: [], mode: "static" } } };
      return { body: state(0, []) };
    });
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    const scroll = await screen.findByTestId("site-plan-mode-scroll");
    fireEvent.click(scroll);
    expect((await screen.findByTestId("site-plan-error")).textContent).toContain("The plan changed in another tab.");
    expect(scroll.getAttribute("aria-checked")).toBe("true");
    expect((screen.getByTestId("site-build-first") as HTMLButtonElement).disabled).toBe(true);
  });

  it("waits for the selected mode to be saved before building from frames", async () => {
    const plan = { sections: [], palette: null, fontItemIds: [], mode: "static" };
    let finishPut!: () => void;
    const put = new Promise<void>((resolve) => { finishPut = resolve; });
    let modeAtBuild: unknown;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/site/plan")) {
        if (init?.method === "PUT") {
          await put;
          plan.mode = JSON.parse(String(init.body)).mode;
        }
        return Response.json({ plan });
      }
      if (url.endsWith("/site/build")) {
        modeAtBuild = plan.mode;
        return Response.json({ state: state(1, [version(1, "build")]), version: version(1, "build") });
      }
      return url.endsWith(".html") ? new Response(HTML) : Response.json(state(0, []));
    });
    vi.stubGlobal("fetch", fetch);
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-plan-mode-scroll"));
    const build = screen.getByTestId("site-build-first") as HTMLButtonElement;
    await waitFor(() => expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
    expect(build.disabled).toBe(true);
    await act(async () => { finishPut(); });
    expect(build.disabled).toBe(false);
    fireEvent.click(build);
    await waitFor(() => expect(modeAtBuild).toBe("scroll"));
  });

  it("constrains a long unbroken page title and keeps its accessible name", async () => {
    const title = "A".repeat(120);
    const current = { ...state(1, [version(1, "build")]), pages: [PAGE, { path: "about", title, file: "about.html" }] };
    mockFetch((c) => c.url.endsWith(".html") ? { body: null, text: HTML } : { body: current });
    wrap(<div style={{ width: 390 }}><SiteEditor makeId={MAKE} variant="panel" /></div>);
    const page = await screen.findByRole("button", { name: title });
    expect(page.className).toContain("max-w-full");
    expect(page.querySelector(".truncate")?.textContent).toBe(title);
  });

  it("shows the empty state and builds from frames", async () => {
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: state(1, [version(1, "build")]), version: version(1, "build") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: state(0, []) }));
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-build-first"));
    await screen.findByTestId("site-preview-host");
    const build = calls.find((c) => c.url.endsWith("/site/build"))!;
    expect(build.body).toEqual({ source: "canvas", expectRev: 0 });
    const frame = await screen.findByTitle(/Home/);
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect(frame.getAttribute("src")).toBe(`/makes/site/${MAKE}/1/index.html`);
    expect(screen.getByTestId("site-status").textContent).toContain("Version 1");
  });

  it("selects from the element list, applies an edit, and Escape returns focus to the preview host", async () => {
    const after = state(2, [version(2, "edit"), version(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: after, version: after.versions[0] } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: state(1, [version(1, "build")]) }));
    wrap(<SiteEditor makeId={MAKE} variant="page" />);
    fireEvent.click(await screen.findByTestId("site-outline-sh1"));
    const text = screen.getByTestId("site-inspector-text") as HTMLTextAreaElement;
    expect(text.value).toBe("Hello there");
    fireEvent.change(text, { target: { value: "New headline" } });
    fireEvent.click(screen.getByTestId("site-inspector-apply"));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith("/site/edit"))).toBe(true));
    expect(calls.find((c) => c.url.endsWith("/site/edit"))!.body).toEqual({ rev: 1, edits: [{ op: "text", page: "index", stashId: "sh1", text: "New headline" }] });
    await waitFor(() => expect(screen.getByTestId("site-status").textContent).toContain("Version 2"));
    fireEvent.keyDown(screen.getByTestId("site-inspector-text"), { key: "Escape" });
    expect(screen.queryByTestId("site-inspector")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("site-preview-host"));
  });

  it("steps back with Cmd+Z outside fields, and asks before a rebuild replaces edits", async () => {
    const now = state(2, [version(2, "edit"), version(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: state(3, [version(3, "restore"), ...now.versions]), version: version(3, "restore") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    const build = await screen.findByTestId("site-build");
    expect(editsSinceBuild(now)).toBe(1);
    fireEvent.click(build);
    expect(build.textContent).toContain("Replace 1 edit?");
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    fireEvent.keyDown(build, { key: "Escape" });
    // S3b-1 decision 13: the stored-description build is "Build again"; frames regenerate only by "Replace from canvas".
    expect(build.textContent).toContain("Build again");
    expect(screen.getByTestId("site-replace").textContent).toContain("Replace from canvas");
    const outer = vi.fn();
    document.addEventListener("keydown", outer);
    fireEvent.keyDown(screen.getByTestId("site-preview-host"), { key: "z", metaKey: true });
    document.removeEventListener("keydown", outer);
    expect(outer).not.toHaveBeenCalled(); // audit 2026-12-09: the canvas undo does not run as well
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/site/versions"))?.body).toEqual({ rev: 2, restoreRev: 1 }));
  });

  it("explains a conflict and a missing site", async () => {
    mockFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "The site changed since you loaded it", rev: 3 } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: state(1, [version(1, "build")]) }));
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-export"));
    expect((await screen.findByTestId("site-error")).textContent).toContain("The site changed");
    cleanup();
    mockFetch(() => ({ status: 404, body: { error: "make not found" } }));
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    expect((await screen.findByTestId("site-load-error")).textContent).toContain("no longer exists");
    expect(screen.queryByTestId("site-retry")).toBeNull();
  });

  it("shows the export folder after an export", async () => {
    mockFetch((c) =>
      c.url.endsWith("/export") ? { body: { rev: 1, folder: "/tmp/x/export/site-r1", files: ["index.html", "styles.css"], bytes: 4096 } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: state(1, [version(1, "build")]) },
    );
    wrap(<SiteEditor makeId={MAKE} variant="panel" />);
    fireEvent.click(await screen.findByTestId("site-export"));
    const card = await screen.findByTestId("site-export-result");
    expect(card.textContent).toContain("2 files");
    expect(card.textContent).toContain("/tmp/x/export/site-r1");
  });
});

describe("step back", () => {
  it("walks back through edits instead of toggling between the last two versions", () => {
    const v = [version(3, "edit"), version(2, "edit"), version(1, "build")];
    const s3 = state(3, v);
    expect(stepBackTarget(s3)).toBe(2);
    const s4 = state(4, [version(4, "restore", { fromRev: 2 }), ...v]);
    expect(contentRev(s4, 4)).toBe(2);
    expect(stepBackTarget(s4)).toBe(1);
    expect(editsSinceBuild(s4)).toBe(1);
    const s5 = state(5, [version(5, "restore", { fromRev: 1 }), ...s4.versions]);
    expect(stepBackTarget(s5)).toBeNull();
    expect(editsSinceBuild(s5)).toBe(0);
  });

  it("takes Escape and Cmd+Z from inside the sandboxed preview", async () => {
    const now = state(2, [version(2, "edit"), version(1, "build")]);
    const calls = mockFetch((c) => (c.method === "POST" ? { body: { state: state(3, [version(3, "restore", { fromRev: 1 }), ...now.versions]), version: version(3, "restore") } } : c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    const onClose = vi.fn();
    wrap(<SiteEditor makeId={MAKE} variant="panel" onClose={onClose} />);
    const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
    const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
    post({ type: "stash-site-select", stashId: "sh1", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello there", tag: "h1", editable: true, href: null, alt: null });
    expect(await screen.findByTestId("site-inspector")).toBeTruthy();
    post({ type: "stash-site-key", key: "Escape" });
    expect(screen.queryByTestId("site-inspector")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("site-preview-host"));
    post({ type: "stash-site-key", key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    post({ type: "stash-site-key", key: "undo" });
    await waitFor(() => expect(calls.find((c) => c.url.endsWith("/site/versions"))?.body).toEqual({ rev: 2, restoreRev: 1 }));
    post({ type: "stash-site-key", key: "rm -rf" });
  });
});

describe("site panel and the canvas selection (S2b)", () => {
  it("ignores zoom-exit, and a panel pick and a canvas pick replace each other; closing the panel keeps a canvas pick", async () => {
    const now = state(2, [version(2, "edit"), version(1, "build")]);
    mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: now }));
    const onClose = vi.fn();
    const view = wrap(<SiteEditor makeId={MAKE} variant="panel" onClose={onClose} />);
    const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
    const post = (data: unknown) => act(() => window.dispatchEvent(new MessageEvent("message", { data, source: frame.contentWindow })));
    const pick = { type: "stash-site-select", stashId: "sh1", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello there", tag: "h1", editable: true, href: null, alt: null };
    post(pick);
    expect(await screen.findByTestId("site-inspector")).toBeTruthy();
    expect(getSiteSelectionEntry()?.owner.surface).toBe("panel");
    post({ type: "stash-site-key", key: "zoom-exit" });
    expect(screen.getByTestId("site-inspector")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    const canvasPick = { makeId: MAKE, rev: 2, page: "index", stashId: "sp1", tag: "p", text: "Body copy" };
    act(() => setSiteSelection(canvasPick, { surface: "canvas", canvasId: "c1", frameId: "f1" }));
    await waitFor(() => expect(screen.queryByTestId("site-inspector")).toBeNull());
    expect(getSiteSelectionEntry()?.owner.surface).toBe("canvas");

    post(pick);
    await waitFor(() => expect(getSiteSelectionEntry()?.owner.surface).toBe("panel"));

    act(() => setSiteSelection(canvasPick, { surface: "canvas", canvasId: "c1", frameId: "f1" }));
    view.unmount();
    expect(getSiteSelectionEntry()?.selection.stashId).toBe("sp1");
    setSiteSelection(null);
  });
});

describe("site panel", () => {
  it("starts a site for a frame with no make, and says so when the make service is not built", async () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    const frame = getFrame(doc, id)!;
    mockFetch(() => ({ status: 501, body: { error: "" } }));
    const P = Panel!;
    wrap(<P canvasId="c1" doc={doc} frame={frame} selectedNodeIds={[id]} />);
    fireEvent.click(screen.getByTestId("site-start"));
    expect((await screen.findByTestId("site-start-error")).textContent).toContain("not available");
    expect(getFrame(doc, id)!.makeId).toBeNull();
  });

  it("keeps pointer and wheel events inside the panel and marks it as a hotkey boundary", () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    mockFetch(() => ({ status: 501, body: { error: "" } }));
    const P = Panel!;
    const outer = { down: vi.fn(), wheel: vi.fn() };
    wrap(
      <div onPointerDown={outer.down} onWheel={outer.wheel}>
        <P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />
      </div>,
    );
    const panel = screen.getByTestId("site-panel");
    expect(panel.hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.pointerDown(screen.getByTestId("site-start"));
    fireEvent.wheel(screen.getByTestId("site-start"));
    expect(outer.down).not.toHaveBeenCalled();
    expect(outer.wheel).not.toHaveBeenCalled();
  });

  it("a new make on the frame is a new editor: the old make's panel pick does not carry over at the same rev", async () => {
    const MAKE2 = `m_${"b".repeat(32)}`;
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    setFrameMake(doc, id, MAKE, LOCAL);
    const of = (makeId: string) => ({ ...state(2, [version(2, "edit"), version(1, "build")]), makeId, frameId: id });
    mockFetch((c) => (c.url.endsWith(".html") ? { body: null, text: HTML } : { body: of(c.url.includes(MAKE2) ? MAKE2 : MAKE) }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // The new make's state is already cached (another frame showed it): no loading gap clears the pick by chance.
    qc.setQueryData(siteKey(MAKE2), of(MAKE2));
    const P = Panel!;
    const ui = () => (
      <QueryClientProvider client={qc}>
        <P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />
      </QueryClientProvider>
    );
    const view = render(ui());
    const frame = (await screen.findByTitle(/Home/)) as HTMLIFrameElement;
    const pick = { type: "stash-site-select", stashId: "sh1", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello there", tag: "h1", editable: true, href: null, alt: null };
    act(() => window.dispatchEvent(new MessageEvent("message", { data: pick, source: frame.contentWindow })));
    expect(await screen.findByTestId("site-inspector")).toBeTruthy();
    expect(getSiteSelectionEntry()?.selection.makeId).toBe(MAKE);

    setFrameMake(doc, id, MAKE2, LOCAL);
    view.rerender(ui());
    await waitFor(() => expect((screen.getByTitle(/Home/) as HTMLIFrameElement).src).toContain(MAKE2));
    expect(screen.queryByTestId("site-inspector")).toBeNull();
    expect(getSiteSelectionEntry()).toBeNull();
  });

  it("links the frame to the new make, and Escape collapses to a pill that takes focus", async () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, LOCAL);
    mockFetch((c) =>
      c.url === "/api/makes"
        ? { body: { make: { id: MAKE, canvasId: "c1", frameId: id, makeType: "site", title: "Site", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() } } }
        : { body: state(0, []) },
    );
    const P = Panel!;
    const { rerender } = wrap(<P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />);
    await act(async () => fireEvent.click(screen.getByTestId("site-start")));
    await waitFor(() => expect(getFrame(doc, id)!.makeId).toBe(MAKE));
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <P canvasId="c1" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} />
      </QueryClientProvider>,
    );
    await screen.findByTestId("site-empty");
    fireEvent.keyDown(screen.getByTestId("site-editor"), { key: "Escape" });
    const pill = await screen.findByTestId("site-panel-open");
    expect(document.activeElement).toBe(pill);
  });
});
