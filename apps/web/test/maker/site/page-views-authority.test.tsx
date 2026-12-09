/**
 * S3a-2a, Step 5: selection and authority through the owner frame. A pick in a page view keeps the view as its
 * surface owner (decision 14) and is rechecked at send by the presentation rule and the exact page and revision.
 * Interact undo from a view checks the owner's lock (decision 15).
 */
import { createCanvasDoc, createFrame, listFrames, remove } from "@stash/doc";
import * as toast from "@/library/Toast";
import type { FrameNode, SiteState } from "@stash/schema";
import type * as Y from "yjs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { __resetFrameViews } from "@/maker/site/frame-view";
import { __resetInteract, getActivePreview } from "@/maker/site/interact";
import { Overlay } from "@/maker/site/overlay";
import { CHANGED_DURING_SEND, recheckSiteSelection } from "@/maker/site/recheck";
import { getSiteSelectionEntry, setSiteSelection } from "@/maker/site/selection-store";
import { __resetFrameStarts } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";

const MAKE = `m_${"9".repeat(32)}`;
const U = "local-user" as const;
const PAGES = [
  { path: "index", title: "Home", file: "index.html" },
  { path: "programs", title: "Programs", file: "programs.html" },
];

function canvas({ ownerLocked = false } = {}) {
  const doc = createCanvasDoc();
  const ownerId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Site", x: 0, y: 0, makeId: MAKE }, U);
  const viewId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Programs", x: 2000, y: 0, makeId: MAKE, sitePage: "programs" }, U);
  const state = (rev = 2, pages = PAGES): SiteState =>
    ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId: ownerId, rev, pages, versions: [{ rev: 2, kind: "edit", fromRev: null }, { rev: 1, kind: "build", fromRev: null }], spec: null, lastExport: null }) as unknown as SiteState;
  if (ownerLocked) doc.getMap<Y.Map<unknown>>("artboards").get(ownerId)!.set("locked", true);
  const frames = () => listFrames(doc) as FrameNode[];
  return { doc, ownerId, viewId, state, frames };
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  __resetInteract();
  __resetFrameViews();
  setSiteSelection(null);
  vi.unstubAllGlobals();
});

describe("a pick in a page view is rechecked at send by the presentation rule", () => {
  const pick = (c: ReturnType<typeof canvas>, page = "programs") =>
    setSiteSelection({ makeId: MAKE, rev: 2, page, stashId: "s1", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: c.viewId });
  const check = (c: ReturnType<typeof canvas>, state: SiteState) => recheckSiteSelection({ canvasId: "c1", doc: c.doc, selectedNodeIds: () => [c.viewId], readState: async () => state })!;

  it("holds while the owner is here and the view's page and rev match", async () => {
    const c = canvas();
    pick(c);
    const r = await check(c, c.state());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.confirm()).toBeNull();
  });

  it("is stale when the owner frame is gone, the rev moved, the page left, or the pick is not the view's page", async () => {
    let c = canvas();
    pick(c);
    remove(c.doc, [c.ownerId], U);
    expect((await check(c, c.state())).ok).toBe(false);
    c = canvas();
    pick(c);
    expect((await check(c, c.state(3))).ok).toBe(false);
    c = canvas();
    pick(c);
    expect((await check(c, c.state(2, [PAGES[0]!]))).ok).toBe(false);
    c = canvas();
    pick(c, "index");
    expect((await check(c, c.state())).ok).toBe(false);
  });
});

describe("confirm re-runs the presentation rule after the read (fix batch B6)", () => {
  const pick = (c: ReturnType<typeof canvas>) =>
    setSiteSelection({ makeId: MAKE, rev: 2, page: "programs", stashId: "s1", tag: "h1", text: "Hi" }, { surface: "canvas", canvasId: "c1", frameId: c.viewId });
  const check = (c: ReturnType<typeof canvas>) => recheckSiteSelection({ canvasId: "c1", doc: c.doc, selectedNodeIds: () => [c.viewId], readState: async () => c.state() })!;

  it("refuses when the owner frame is deleted between the read and the confirm", async () => {
    const c = canvas();
    pick(c);
    const r = await check(c);
    expect(r.ok).toBe(true);
    remove(c.doc, [c.ownerId], U);
    if (r.ok) expect(r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelectionEntry()).toBeNull();
  });

  it("refuses when the view's page path changes between the read and the confirm", async () => {
    const c = canvas();
    pick(c);
    const r = await check(c);
    expect(r.ok).toBe(true);
    c.doc.getMap<Y.Map<unknown>>("artboards").get(c.viewId)!.set("sitePage", "index");
    if (r.ok) expect(r.confirm()).toBe(CHANGED_DURING_SEND);
  });
});

describe("Interact from a page view", () => {
  function show(c: ReturnType<typeof canvas>) {
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(String(url));
        return new Promise<Response>(() => {});
      }),
    );
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
    qc.setQueryData(siteKey(MAKE), c.state());
    const frames = c.frames();
    const noop = () => undefined;
    render(
      <QueryClientProvider client={qc}>
        <FrameLayer
          canvasId="c1"
          frames={frames}
          childrenOf={new Map()}
          selected={new Set([c.viewId])}
          zoom={0.5}
          view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }}
          editingId={null}
          dropTargetId={null}
          guides={[]}
          onNodeDown={noop}
          onResizeDown={noop}
          onEditText={noop}
          onCommitText={noop}
          onCancelEdit={noop}
        />
        <Overlay canvasId="c1" doc={c.doc} frames={frames} childrenOf={new Map()} selected={new Set([c.viewId])} zoom={0.5} select={vi.fn()} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByTestId(`site-bar-interact-${c.viewId}`));
    expect(getActivePreview()).toMatchObject({ frameId: c.viewId, page: "programs", rev: 2 });
    const el = screen.getByTestId(`maker-frame-site-${c.viewId}`) as HTMLIFrameElement;
    const send = (data: unknown) => act(() => void window.dispatchEvent(new MessageEvent("message", { source: el.contentWindow, data })));
    return { posts, send };
  }

  it("a pick keeps the view as its surface owner, with the view's page", () => {
    const c = canvas();
    const { send } = show(c);
    send({ type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 1, height: 1 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null });
    expect(getSiteSelectionEntry()?.owner).toEqual({ surface: "canvas", canvasId: "c1", frameId: c.viewId, makeId: MAKE, page: "programs", rev: 2 });
  });

  it("undo steps the site back when the owner is unlocked", async () => {
    const c = canvas();
    const { posts, send } = show(c);
    send({ type: "stash-site-key", key: "undo" });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toContain(`/${MAKE}/site/versions`);
  });

  it("undo changes nothing when the owner is locked, though the view is not", async () => {
    const c = canvas({ ownerLocked: true });
    const { posts, send } = show(c);
    send({ type: "stash-site-key", key: "undo" });
    await new Promise((r) => setTimeout(r, 20));
    expect(posts).toHaveLength(0);
  });

  it("undo refuses with a message when the owner is locked after entering Interact from the view (fix batch W4)", async () => {
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const c = canvas();
    const { posts, send } = show(c);
    // A peer locks the owner; the view's own frame stays unlocked and this page has not re-rendered.
    c.doc.getMap<Y.Map<unknown>>("artboards").get(c.ownerId)!.set("locked", true);
    send({ type: "stash-site-key", key: "undo" });
    await new Promise((r) => setTimeout(r, 20));
    expect(posts).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/locked/i) });
    spy.mockRestore();
  });

  it("undo refuses when the active view stopped being a view and the owner is locked (verify round)", async () => {
    const spy = vi.spyOn(toast, "showToast").mockImplementation(() => undefined as never);
    const c = canvas();
    const { posts, send } = show(c);
    // A peer locks the owner and turns the view into an ordinary frame that still carries the make id.
    const boards = c.doc.getMap<Y.Map<unknown>>("artboards");
    boards.get(c.ownerId)!.set("locked", true);
    boards.get(c.viewId)!.delete("sitePage");
    send({ type: "stash-site-key", key: "undo" });
    await new Promise((r) => setTimeout(r, 20));
    expect(posts).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith({ message: expect.stringMatching(/owner unavailable/i) });
    spy.mockRestore();
  });
});
