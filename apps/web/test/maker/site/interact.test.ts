/** Interact on the canvas (S2b): the message gate, the one-active rule, exits and focus, devices and the send recheck. */
import { createCanvasDoc, createFrame, setFrameMake } from "@stash/doc";
import type { SiteState } from "@stash/schema";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDevicesFrame, setFrameDevices } from "@/maker/site/frame-view";
import {
  __resetInteract,
  enterInteract,
  exitInteract,
  gatePreviewMessage,
  getActivePreview,
  isInteracting,
  registerActiveFrame,
  type PreviewTarget,
} from "@/maker/site/interact";
import { CHANGED_DURING_SEND, recheckSiteSelection, STALE_SELECTION } from "@/maker/site/recheck";
import { getSiteSelection, setSiteSelection } from "@/maker/site/selection-store";

const MAKE = `m_${"a".repeat(32)}`;
const target = (frameId: string, extra: Partial<PreviewTarget> = {}): PreviewTarget => ({ canvasId: "c1", frameId, makeId: MAKE, page: "index", rev: 2, device: "desktop", ...extra });
const select = { type: "stash-site-select", stashId: "s3", rect: { x: 0, y: 0, width: 10, height: 10 }, text: "Hello", tag: "h1", editable: true, href: null, alt: null };

/** An iframe in the document, so it has a contentWindow of its own. */
function iframe(): HTMLIFrameElement {
  const el = document.createElement("iframe");
  document.body.appendChild(el);
  return el;
}

afterEach(() => {
  __resetInteract();
  setSiteSelection(null);
  setFrameDevices(getDevicesFrame() ?? "", false);
  document.body.innerHTML = "";
});

describe("interact gate", () => {
  it("takes a message only from the registered active iframe of the current generation", () => {
    const live = (frameId: string) => target(frameId);
    const passive = iframe();
    const old = iframe();
    const a1 = enterInteract(target("f1"));
    registerActiveFrame(a1.gen, old);
    const a2 = enterInteract(target("f1"));
    // An old generation cannot register, and its window is no longer the active one.
    registerActiveFrame(a1.gen, passive);
    expect(gatePreviewMessage({ source: old.contentWindow, data: select }, live)).toBeNull();
    // Before the new iframe registers, nothing passes.
    expect(gatePreviewMessage({ source: passive.contentWindow, data: select }, live)).toBeNull();
    const cur = iframe();
    registerActiveFrame(a2.gen, cur);
    expect(gatePreviewMessage({ source: passive.contentWindow, data: select }, live)).toBeNull();
    expect(gatePreviewMessage({ source: cur.contentWindow, data: select }, live)?.kind).toBe("select");
    expect(gatePreviewMessage({ source: cur.contentWindow, data: { type: "stash-site-key", key: "zoom-exit" } }, live)).toMatchObject({ kind: "key", key: "zoom-exit" });
    // Schema: an unknown key or extra field is dropped.
    expect(gatePreviewMessage({ source: cur.contentWindow, data: { type: "stash-site-key", key: "Tab" } }, live)).toBeNull();
    expect(gatePreviewMessage({ source: cur.contentWindow, data: { ...select, extra: 1 } }, live)).toBeNull();
    // After exit, the same window counts for nothing.
    exitInteract("keep");
    expect(gatePreviewMessage({ source: cur.contentWindow, data: select }, live)).toBeNull();
  });

  it("exits and drops the message when the frame no longer shows what the active view registered", () => {
    const el = iframe();
    const a = enterInteract(target("f1"));
    registerActiveFrame(a.gen, el);
    expect(gatePreviewMessage({ source: el.contentWindow, data: select }, () => target("f1", { rev: 3 }))).toBeNull();
    expect(isInteracting()).toBe(false);

    const b = enterInteract(target("f1"));
    registerActiveFrame(b.gen, el);
    expect(gatePreviewMessage({ source: el.contentWindow, data: select }, () => null)).toBeNull();
    expect(isInteracting()).toBe(false);
  });

  it("keeps one active view across two frames: entering a second ends the first", () => {
    const one = iframe();
    const a = enterInteract(target("f1"));
    registerActiveFrame(a.gen, one);
    const two = iframe();
    const b = enterInteract(target("f2", { device: "phone" }));
    registerActiveFrame(b.gen, two);
    expect(getActivePreview()).toMatchObject({ frameId: "f2", device: "phone" });
    const live = (frameId: string, device: PreviewTarget["device"]) => target(frameId, { device });
    expect(gatePreviewMessage({ source: one.contentWindow, data: select }, live)).toBeNull();
    expect(gatePreviewMessage({ source: two.contentWindow, data: select }, live)?.active.frameId).toBe("f2");
  });
});

describe("interact exits and focus", () => {
  it("keep moves focus off the active iframe: to the frame, or the canvas host when the frame is gone", () => {
    const host = document.createElement("div");
    host.dataset.testid = "canvas-host";
    host.tabIndex = -1;
    document.body.append(host);
    const a = enterInteract(target("gone-frame"));
    const el = iframe();
    el.tabIndex = 0;
    registerActiveFrame(a.gen, el);
    el.focus();
    exitInteract("keep");
    expect(document.activeElement).toBe(host);
  });

  it("an unmounted active iframe ends its generation, unless the same generation attaches again in the same task", async () => {
    const a = enterInteract(target("f1"));
    const el = iframe();
    registerActiveFrame(a.gen, el);
    // React may detach and attach a ref again (a remount in development): that keeps Interact.
    registerActiveFrame(a.gen, null);
    registerActiveFrame(a.gen, el);
    await Promise.resolve();
    expect(isInteracting()).toBe(true);
    registerActiveFrame(a.gen, null);
    await Promise.resolve();
    expect(isInteracting()).toBe(false);
  });

  function frames() {
    const host = document.createElement("div");
    host.dataset.testid = "canvas-host";
    host.tabIndex = -1;
    const f1 = document.createElement("div");
    f1.dataset.testid = "maker-frame-f1";
    f1.tabIndex = -1;
    document.body.append(host, f1);
    return { host, f1 };
  }

  it("Escape and the modifier wheel put focus back on the frame", () => {
    const { f1 } = frames();
    enterInteract(target("f1"));
    exitInteract("frame");
    expect(isInteracting()).toBe(false);
    expect(document.activeElement).toBe(f1);
  });

  it("a culled or unmounted frame puts focus on the canvas host", () => {
    const { host, f1 } = frames();
    enterInteract(target("f1"));
    exitInteract("host");
    expect(document.activeElement).toBe(host);

    f1.remove();
    enterInteract(target("f1"));
    exitInteract("frame"); // the frame is gone: the host takes focus
    expect(document.activeElement).toBe(host);
  });

  it("a press in the chat keeps its own focus", () => {
    frames();
    const field = document.createElement("textarea");
    document.body.append(field);
    field.focus();
    enterInteract(target("f1"));
    exitInteract("keep");
    expect(document.activeElement).toBe(field);
  });

  it("the bar's Exit puts focus on the Interact button that takes its place", () => {
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (cb(0), 0));
    frames();
    const btn = document.createElement("button");
    btn.dataset.testid = "site-bar-interact-f1";
    document.body.append(btn);
    enterInteract(target("f1"));
    exitInteract("bar");
    expect(document.activeElement).toBe(btn);
    raf.mockRestore();
  });
});

describe("devices", () => {
  it("are on for one frame at a time", () => {
    setFrameDevices("f1", true);
    expect(getDevicesFrame()).toBe("f1");
    setFrameDevices("f2", true);
    expect(getDevicesFrame()).toBe("f2");
    setFrameDevices("f1", false); // not f1's to turn off
    expect(getDevicesFrame()).toBe("f2");
    setFrameDevices("f2", false);
    expect(getDevicesFrame()).toBeNull();
  });
});

describe("selection recheck at send", () => {
  const state = (rev: number, frameId: string, pages = ["index", "about"], extra: Partial<SiteState> = {}): SiteState =>
    ({ makeId: MAKE, title: "Drop", canvasId: "c1", frameId, rev, pages: pages.map((p) => ({ path: p, file: `${p}.html`, title: p })), versions: [], spec: null, lastExport: null, ...extra }) as unknown as SiteState;
  function setup(page = "index") {
    const doc = createCanvasDoc();
    const frameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", x: 0, y: 0 }, "local-user");
    setFrameMake(doc, frameId, MAKE, "local-user");
    setSiteSelection({ makeId: MAKE, rev: 2, page, stashId: "s3", tag: "h1", text: "Hello" }, { surface: "canvas", canvasId: "c1", frameId });
    return { doc, frameId };
  }
  const input = (doc: ReturnType<typeof createCanvasDoc>, ids: string[], readState: (m: string) => Promise<SiteState>, canvasId = "c1") => ({ canvasId, doc, selectedNodeIds: () => ids, readState });
  const lineOf = (r: Awaited<ReturnType<typeof recheckSiteSelection>>) => (r && !r.ok ? r.line : r?.confirm() ?? null);

  it("is null with no selection", () => {
    expect(recheckSiteSelection(input(createCanvasDoc(), [], async () => state(2, "f")))).toBeNull();
  });

  it("holds when the fresh state is owned, the rev and the page match; it hands back the exact stored selection", async () => {
    const { doc, frameId } = setup();
    const r = await recheckSiteSelection(input(doc, [frameId], async () => state(2, frameId)));
    expect(r?.ok).toBe(true);
    expect(r?.ok && r.selection).toBe(getSiteSelection());
    expect(lineOf(r)).toBeNull();
  });

  it("is stale for a changed rev, and clears the selection", async () => {
    const { doc, frameId } = setup();
    expect(lineOf(await recheckSiteSelection(input(doc, [frameId], async () => state(3, frameId))))).toBe(STALE_SELECTION);
    expect(getSiteSelection()).toBeNull();
  });

  it("is stale for a missing page", async () => {
    const { doc, frameId } = setup("about");
    expect(lineOf(await recheckSiteSelection(input(doc, [frameId], async () => state(2, frameId, ["index"]))))).toBe(STALE_SELECTION);
  });

  it("is stale when the fresh state is not owned by this make, canvas and frame", async () => {
    for (const extra of [{ frameId: "other" }, { canvasId: "c9" }, { makeId: `m_${"f".repeat(32)}` }]) {
      const { doc, frameId } = setup();
      expect(lineOf(await recheckSiteSelection(input(doc, [frameId], async () => state(2, frameId, ["index"], extra))))).toBe(STALE_SELECTION);
    }
  });

  it("is stale for a deleted frame, another canvas, a selection that is not exactly the frame, or a failed read", async () => {
    const read = vi.fn(async () => state(2, "x"));
    let s = setup();
    expect(lineOf(await recheckSiteSelection(input(createCanvasDoc(), [s.frameId], read)))).toBe(STALE_SELECTION);
    s = setup();
    expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], read, "c2")))).toBe(STALE_SELECTION);
    s = setup();
    expect(lineOf(await recheckSiteSelection(input(s.doc, ["other"], read)))).toBe(STALE_SELECTION);
    s = setup();
    // A selected child or pinned panel acts on the frame for the chat, but it is not the frame selection of a canvas pick.
    expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId, "child"], read)))).toBe(STALE_SELECTION);
    expect(read).not.toHaveBeenCalled();
    s = setup();
    expect(lineOf(await recheckSiteSelection(input(s.doc, [s.frameId], () => Promise.reject(new Error("down")))))).toBe(STALE_SELECTION);
  });

  it("does not drop a newer pick made while the read was in flight", async () => {
    const { doc, frameId } = setup();
    let resolve!: (s: SiteState) => void;
    const p = recheckSiteSelection(input(doc, [frameId], () => new Promise((r) => (resolve = r))));
    setSiteSelection({ makeId: MAKE, rev: 3, page: "index", stashId: "s4", tag: "h2", text: "New" }, { surface: "canvas", canvasId: "c1", frameId });
    resolve(state(3, frameId));
    expect(lineOf(await p)).toBe(STALE_SELECTION);
    expect(getSiteSelection()?.stashId).toBe("s4");
  });

  it("a successful check is refused at confirm when the selection, the frame selection or the doc changed during the wait", async () => {
    // A newer pick of the same element (same rev) replaces the entry.
    let s = setup();
    let r = await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId)));
    setSiteSelection({ makeId: MAKE, rev: 2, page: "index", stashId: "s4", tag: "h2", text: "New" }, { surface: "canvas", canvasId: "c1", frameId: s.frameId });
    expect(r?.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelection()?.stashId).toBe("s4");
    // The frame is deselected.
    s = setup();
    const ids = [s.frameId];
    r = await recheckSiteSelection({ canvasId: "c1", doc: s.doc, selectedNodeIds: () => ids, readState: async () => state(2, s.frameId) });
    ids.pop();
    expect(r?.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    // The checked entry no longer holds, so it is dropped: the next send has nothing to check and goes without it.
    expect(getSiteSelection()).toBeNull();
    expect(recheckSiteSelection(input(s.doc, [], async () => state(2, s.frameId)))).toBeNull();
    // The frame now holds another make.
    s = setup();
    r = await recheckSiteSelection(input(s.doc, [s.frameId], async () => state(2, s.frameId)));
    setFrameMake(s.doc, s.frameId, `m_${"e".repeat(32)}`, "local-user");
    expect(r?.ok && r.confirm()).toBe(CHANGED_DURING_SEND);
    expect(getSiteSelection()).toBeNull();
  });
});
