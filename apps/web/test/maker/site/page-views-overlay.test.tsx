/**
 * S3a-2a, Step 4: "Show all pages" on the owner frame's bar (decision 2) and the page view's own bar (decision 12).
 * Nothing new mounts in Google mode (decision 13).
 */
import { createCanvasDoc, createFrame, createUndoManager, getFrame, listFrames, showSitePages } from "@stash/doc";
import { WORLD_LIMIT, type FrameNode, type SiteState } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as toast from "@/library/Toast";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { __resetFrameViews, getFramePage, setFramePage } from "@/maker/site/frame-view";
import { __resetInteract, getActivePreview } from "@/maker/site/interact";
import { Overlay } from "@/maker/site/overlay";
import { getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";
import { __resetFrameStarts } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";

const MAKE = `m_${"f".repeat(32)}`;
const U = "local-user" as const;
const page = (path: string, title: string) => ({ path, title, file: `${path}.html` });
const THREE = [page("index", "Home"), page("programs", "Programs"), page("contact", "Contact")];

function setup({ pages = THREE, google = false, withOwner = true } = {}) {
  const doc = createCanvasDoc();
  const ownerId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, U);
  const state: SiteState = { makeId: MAKE, title: "Drop", canvasId: "c1", frameId: ownerId, rev: 2, pages, versions: [], spec: null, lastExport: null };
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(state), { status: 200, headers: { "content-type": "application/json" } })));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  qc.setQueryData(siteKey(MAKE), state);
  const select = vi.fn();
  const wrap = (children: ReactNode) => {
    const inner = <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    return google ? <AgentCapabilityProvider capabilities={{ agent: true, generation: false, authorityKey: "operator" }}>{inner}</AgentCapabilityProvider> : inner;
  };
  const ui = (selected: string[], undo?: ReturnType<typeof createUndoManager>) => {
    const frames = listFrames(doc).filter((f) => withOwner || f.id !== ownerId) as FrameNode[];
    return wrap(
      <>
        {frames.map((f) => (
          <div key={f.id} data-testid={`maker-frame-${f.id}`} tabIndex={-1} />
        ))}
        <Overlay canvasId="c1" doc={doc} frames={frames} childrenOf={new Map()} selected={new Set(selected)} zoom={0.5} select={select} undo={undo} />
      </>,
    );
  };
  return { doc, ownerId, state, select, ui, qc };
}
const views = (doc: ReturnType<typeof createCanvasDoc>) => listFrames(doc).filter((f) => typeof (f as { sitePage?: unknown }).sitePage === "string") as (FrameNode & { sitePage: string })[];

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  __resetFrameViews();
  __resetInteract();
  setSiteSelection(null);
  vi.unstubAllGlobals();
});

describe("Show all pages on the owner frame's bar", () => {
  it("is a segment-style button, shown only when the revision has more than one page", () => {
    let s = setup({ pages: [THREE[0]!] });
    render(s.ui([s.ownerId]));
    expect(screen.queryByTestId(`site-bar-show-pages-${s.ownerId}`)).toBeNull();
    cleanup();
    s = setup();
    render(s.ui([s.ownerId]));
    const b = screen.getByTestId(`site-bar-show-pages-${s.ownerId}`);
    expect(b.textContent).toBe("Show all pages");
    expect(b.className).toContain("h-6");
  });

  it("creates one view per other page in one undo step, sets the owner to home, clears its canvas pick; a second press creates nothing", () => {
    const s = setup();
    const undo = createUndoManager(s.doc);
    setFramePage(s.ownerId, "programs");
    setSiteSelection({ makeId: MAKE, rev: 2, page: "programs", stashId: "s1", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: s.ownerId });
    const { rerender } = render(s.ui([s.ownerId]));
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    const made = views(s.doc);
    expect(made.map((v) => [v.sitePage, v.name, v.makeId])).toEqual([
      ["programs", "Programs", MAKE],
      ["contact", "Contact", MAKE],
    ]);
    const owner = getFrame(s.doc, s.ownerId)!;
    for (const v of made) expect([v.width, v.height, v.top]).toEqual([owner.width, owner.height, owner.top]);
    expect(getFramePage(s.ownerId)).toBe("index");
    expect(getSiteSelection()).toBeNull();
    rerender(s.ui([s.ownerId]));
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    expect(views(s.doc)).toHaveLength(2);
    act(() => undo.undo());
    expect(views(s.doc)).toHaveLength(0);
    expect(getFrame(s.doc, s.ownerId)).toBeTruthy();
  });
});

describe("a page view's bar", () => {
  it("offers Interact, Open full (its page) and Select site owner, and nothing else", () => {
    const s = setup();
    render(s.ui([s.ownerId]));
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    cleanup();
    const v = views(s.doc)[0]!;
    render(s.ui([v.id]));
    const open = screen.getByTestId(`site-bar-open-${v.id}`);
    expect(open.getAttribute("href")).toContain(`/makes/site/${MAKE}/2/programs.html`);
    expect(open.getAttribute("target")).toBe("_blank");
    for (const gone of ["build", "export", "page", "devices", "ask", "show-pages", "source", "built"]) expect(screen.queryByTestId(`site-bar-${gone}-${v.id}`)).toBeNull();
    expect(screen.queryByTestId(`site-start-card-${v.id}`)).toBeNull();
    fireEvent.click(screen.getByTestId(`site-bar-select-owner-${v.id}`));
    expect(s.select).toHaveBeenCalledWith([s.ownerId]);
    fireEvent.click(screen.getByTestId(`site-bar-interact-${v.id}`));
    expect(getActivePreview()).toMatchObject({ canvasId: "c1", frameId: v.id, makeId: MAKE, page: "programs", rev: 2, device: "desktop" });
  });

  it("without its owner on the canvas: no Interact, no Select site owner, a named state", () => {
    const s = setup({ withOwner: false });
    const id = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "Programs", x: 2000, y: 0, makeId: MAKE, sitePage: "programs" }, U);
    render(s.ui([id]));
    expect(screen.queryByTestId(`site-bar-interact-${id}`)).toBeNull();
    expect(screen.queryByTestId(`site-bar-select-owner-${id}`)).toBeNull();
    expect(screen.getByTestId(`site-bar-owner-gone-${id}`).textContent).toBe("Site owner unavailable");
  });

  it("an orphan copy (no make) gets no start card and no bar", () => {
    const s = setup();
    const id = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 4000, y: 0, sitePage: "programs" }, U);
    render(s.ui([id]));
    expect(screen.queryByTestId(`site-start-card-${id}`)).toBeNull();
    expect(screen.queryByTestId(`site-bar-${id}`)).toBeNull();
  });

  it("Google mode mounts nothing: no bar on the owner or on a view", () => {
    const s = setup({ google: true });
    const id = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", x: 2000, y: 0, makeId: MAKE, sitePage: "programs" }, U);
    render(s.ui([id]));
    expect(screen.queryByRole("toolbar")).toBeNull();
    cleanup();
    render(s.ui([s.ownerId]));
    expect(screen.queryByTestId(`site-bar-show-pages-${s.ownerId}`)).toBeNull();
  });
});

describe("a make record that names a page view as its owner (fix batch B3)", () => {
  it("shows no owner-only control on the view: no Open full of the make, no Export, no Show all pages", () => {
    const s = setup();
    showSitePages(s.doc, s.ownerId, THREE, U);
    const v = views(s.doc)[0]!;
    s.qc.setQueryData(siteKey(MAKE), { ...s.state, frameId: v.id });
    render(s.ui([v.id]));
    for (const gone of ["open", "export", "show-pages", "build", "unavailable"]) expect(screen.queryByTestId(`site-bar-${gone}-${v.id}`)).toBeNull();
    expect(screen.getByTestId(`site-bar-owner-gone-${v.id}`).textContent).toContain("Site owner unavailable");
  });
});

describe("Show all pages is its own undo step between local edits (fix batch W2)", () => {
  it("an edit just before and just after stay separate steps (the undo manager merges within 500 ms)", () => {
    const s = setup();
    const undo = createUndoManager(s.doc);
    render(s.ui([s.ownerId], undo));
    const before = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "Before", x: 0, y: 5000 }, U);
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    const after = createFrame(s.doc, { makeType: "site", presetId: "site-desktop", name: "After", x: 0, y: 8000 }, U);
    expect(views(s.doc)).toHaveLength(2);
    act(() => undo.undo());
    expect(getFrame(s.doc, after)).toBeFalsy();
    expect(views(s.doc)).toHaveLength(2);
    act(() => undo.undo());
    expect(views(s.doc)).toHaveLength(0);
    expect(getFrame(s.doc, before)).toBeTruthy();
  });
});

describe("Show all pages with no valid spot (fix batch W5)", () => {
  it("refuses visibly with a toast and writes nothing when the views would leave the world at the bottom", () => {
    const s = setup();
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    s.doc.getMap<import("yjs").Map<unknown>>("artboards").get(s.ownerId)!.set("top", WORLD_LIMIT - 100);
    render(s.ui([s.ownerId]));
    fireEvent.click(screen.getByTestId(`site-bar-show-pages-${s.ownerId}`));
    expect(views(s.doc)).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/room/) });
    spy.mockRestore();
  });
});
