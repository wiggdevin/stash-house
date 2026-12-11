/**
 * S3a-2a decision 9 in the browser: a selected page view never mints or rebinds a make. The inspector shows a notice
 * with "Select site owner" instead of Save, Start or the site editor, and ensure() refuses without a request.
 */
import { LOCAL, createCanvasDoc, createFrame, getFrame, showSitePages } from "@stash/doc";
import type { SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { MakerPanelHost } from "@/maker/MakerPanelHost";
import { MakeActionError, makeActionsApi } from "@/maker/make-actions-api";
import { MAKER_PANELS } from "@/maker/registry";
import { siteKey } from "@/maker/site/useSite";

vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const MAKE = "m_" + "a".repeat(32);
/** The real panels with the site editor replaced: the editor itself is tested elsewhere. */
const PANELS = { ...MAKER_PANELS, site: () => <div data-testid="site-editor-stub" /> };
const PAGES = [
  { path: "index", title: "Home" },
  { path: "programs", title: "Programs" },
];

function siteWithView() {
  const doc = createCanvasDoc();
  const owner = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Gym", x: 0, y: 0, makeId: MAKE }, LOCAL);
  const [view] = showSitePages(doc, owner, PAGES, LOCAL);
  return { doc, owner, view: view! };
}

const siteState = (frameId: string, canvasId = "c"): SiteState =>
  ({ makeId: MAKE, title: "Gym", canvasId, frameId, rev: 1, pages: PAGES.map((p) => ({ ...p, file: `${p.path}.html` })), versions: [], spec: null, lastExport: null }) as unknown as SiteState;

/** The panel host with a query client: `state` is the make's answer (null: the read fails). */
function host(state: SiteState | null, children: ReactNode, google = false) {
  vi.stubGlobal("fetch", async () => (state ? new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } }) : new Response("{}", { status: 500 })));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  if (state) qc.setQueryData(siteKey(MAKE), state);
  const inner = <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  return google ? <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{inner}</AgentCapabilityProvider> : inner;
}

describe("a page view never mints a make (decision 9)", () => {
  it("ensure() refuses a view without any request", async () => {
    const fetches: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetches.push(url);
      return new Response(JSON.stringify({}), { status: 500 });
    });
    const { doc, view } = siteWithView();
    await expect(makeActionsApi.ensure("c", getFrame(doc, view)!)).rejects.toThrow(MakeActionError);
    await expect(makeActionsApi.ensure("c", getFrame(doc, view)!)).rejects.toThrow(/page view/);
    expect(fetches).toEqual([]);
  });

  it("the inspector shows a notice and Select site owner, and no Save, Start or editor", () => {
    const { doc, owner, view } = siteWithView();
    const focus = vi.fn();
    render(host(siteState(owner), <MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[view]} focusNodes={focus} panels={PANELS} />));
    expect(screen.queryByTestId("make-save")).toBeNull();
    expect(screen.queryByTestId("site-editor-stub")).toBeNull();
    expect(screen.queryByRole("button", { name: /Start site/ })).toBeNull();
    expect(screen.getByTestId("site-page-view-notice").textContent).toMatch(/Programs/);
    fireEvent.click(screen.getByRole("button", { name: "Select site owner" }));
    expect(focus).toHaveBeenCalledWith([owner]);
  });

  it("the owner frame keeps its Save and editor", () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({}), { status: 500 }));
    const { doc, owner } = siteWithView();
    render(<QueryClientProvider client={new QueryClient()}><MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[owner]} panels={PANELS} /></QueryClientProvider>);
    expect(screen.getByTestId("make-save")).toBeTruthy();
    expect(screen.getByTestId("site-editor-stub")).toBeTruthy();
    expect(screen.queryByTestId("site-page-view-notice")).toBeNull();
  });
});

describe("the page-view panel's owner is the make's own frame (fix batch W1)", () => {
  it("Select site owner selects SiteState.frameId, not a front-most frame with the same make", () => {
    const { doc, owner, view } = siteWithView();
    const decoy = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Decoy", x: 0, y: 3000, makeId: MAKE }, LOCAL);
    const focus = vi.fn();
    render(host(siteState(owner), <MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[view]} focusNodes={focus} panels={PANELS} />));
    expect(screen.getByTestId("site-page-view-notice").textContent).not.toMatch(/Decoy/);
    fireEvent.click(screen.getByRole("button", { name: "Select site owner" }));
    expect(focus).toHaveBeenCalledWith([owner]);
    expect(focus).not.toHaveBeenCalledWith([decoy]);
  });

  it("offers no owner selection when the binding cannot be verified (read fails, or another canvas)", () => {
    const { doc, owner, view } = siteWithView();
    render(host(null, <MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[view]} focusNodes={vi.fn()} panels={PANELS} />));
    expect(screen.getByTestId("site-page-view-notice")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Select site owner" })).toBeNull();
    cleanup();
    render(host(siteState(owner, "elsewhere"), <MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[view]} focusNodes={vi.fn()} panels={PANELS} />));
    expect(screen.queryByRole("button", { name: "Select site owner" })).toBeNull();
  });
});

describe("Google mode mounts nothing for a selected view (fix batch B5)", () => {
  it("no page-view notice and no Select site owner in the inspector under Google authority", () => {
    const { doc, owner, view } = siteWithView();
    render(host(siteState(owner), <MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[view]} focusNodes={vi.fn()} panels={PANELS} />, true));
    expect(screen.queryByTestId("site-page-view-notice")).toBeNull();
    expect(screen.queryByRole("button", { name: "Select site owner" })).toBeNull();
    expect(screen.queryByTestId("make-save")).toBeNull();
  });
});

describe("ensure re-reads the live frame after each await (fix batch B2)", () => {
  const draft = (frameId: string) => ({ id: MAKE, canvasId: "c", frameId, makeType: "site", title: "Gym", rev: 1, spec: null, madeFrom: [], outputs: [], status: "draft", itemId: null, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const becomeView = (doc: ReturnType<typeof createCanvasDoc>, id: string) => doc.getMap<import("yjs").Map<unknown>>("artboards").get(id)!.set("sitePage", "programs");

  it("Save to Made: a peer turns the frame into a view while the make lookup is pending; nothing is saved", async () => {
    const { doc, owner } = siteWithView();
    const urls: string[] = [];
    render(
      <QueryClientProvider client={new QueryClient()}><MakerPanelHost canvasId="c" doc={doc} selectedNodeIds={[owner]} panels={PANELS} /></QueryClientProvider>,
    );
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith(`/api/makes/${MAKE}`)) {
        becomeView(doc, owner);
        return json({ make: draft(owner) });
      }
      return json({}, 500);
    });
    fireEvent.click(screen.getByTestId("make-save"));
    await waitFor(() => expect(screen.getByTestId("make-actions-status").textContent).toMatch(/page view/));
    expect(urls.filter((u) => u.includes("/save") || u.includes("/export"))).toEqual([]);
  });

  it("a frame with no make: a peer turns it into a view while the create is pending; the make is not returned", async () => {
    const doc = createCanvasDoc();
    const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "New", x: 0, y: 0 }, LOCAL);
    vi.stubGlobal("fetch", async (url: string) => {
      if (url.endsWith("/api/makes")) {
        becomeView(doc, frame);
        return json({ make: draft(frame) }, 201);
      }
      return json({}, 500);
    });
    await expect(makeActionsApi.ensure("c", getFrame(doc, frame)!, () => getFrame(doc, frame))).rejects.toThrow(/page view/);
  });
});
