/**
 * Site frames on the canvas, review fix batch (S2a): the start target (B1, B3), the rebuild request and its yes (B4),
 * one busy state per frame (B5), the bar's binding check (W6), culled and small status (W7), the compact control's
 * place (W8, W9), the Tab order (W10), the card size (W11), Google mode (W13), the start outcome (W14) and touch
 * targets (NIT).
 */
import { createCanvasDoc } from "@stash/doc";
import type { AgentContext, FrameNode, NativeNode, SiteState, SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider, type AgentCapabilities } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { setFrameBuiltView } from "@/maker/site/frame-view";
import { Overlay } from "@/maker/site/overlay";
import { __resetFrameStarts, frameStart, registerCanvasChat } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";
import { controlledBody, ndjson } from "../../agent/ui/helpers";

const MAKE = `m_${"a".repeat(32)}`;
const CONV = `c_${"0".repeat(32)}`;
const PAGE = { path: "index", title: "Home", file: "index.html" };
const frame = (id: string, extra: Partial<FrameNode> = {}): FrameNode =>
  ({ id, type: "frame", name: `Site ${id}`, orderIndex: "a0", left: 720, top: 450, width: 1440, height: 900, scaleX: 1, scaleY: 1, angle: 0, visible: true, locked: false, parentId: null, makeType: "site", presetId: "site-desktop", background: "#ffffff", makeId: null, ...extra }) as FrameNode;
const kid = (f: FrameNode) => ({ id: `${f.id}-t`, type: "text", parentId: f.id }) as unknown as NativeNode;
const version = (rev: number, kind: SiteVersion["kind"]): SiteVersion =>
  ({ rev, kind, createdAt: new Date(Date.now() - rev * 60_000).toISOString(), note: "", pages: [PAGE], bytes: 1000, fromRev: null, warnings: [], source: kind === "build" ? "canvas" : null }) as SiteVersion;
const site = (rev: number, extra: Partial<SiteState> = {}): SiteState => ({
  makeId: MAKE,
  title: "Drop",
  canvasId: "c1",
  frameId: "f1",
  rev,
  pages: rev ? [PAGE] : [],
  versions: rev ? [version(rev, "build")] : [],
  spec: null,
  lastExport: null,
  ...extra,
});
const live: AgentContext = { surface: "canvas", selectedNodeIds: ["f1"], itemIds: [], viewport: { x: 0, y: 0, zoom: 0.5 }, visible: { x: 0, y: 0, width: 2000, height: 1200 } } as AgentContext;

type Call = { url: string; method: string; body: unknown };
/** One fetch stub: the site state and site writes by `site`, the chat by a controlled stream (held open). */
function stubFetch(siteAnswer: (c: Call) => { status?: number; body: unknown } | Promise<never>) {
  const calls: Call[] = [];
  const chat = controlledBody();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      if (call.url.endsWith("/api/agent/chat")) return ndjson(chat.body);
      const r = await siteAnswer(call);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
    }),
  );
  return { calls, chat };
}
const posts = (calls: Call[], path: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(path));

type ShowOpts = { selected?: string[]; zoom?: number; kids?: Record<string, NativeNode[]>; seed?: SiteState; view?: { left: number; top: number; right: number; bottom: number }; caps?: AgentCapabilities };
function show(frames: FrameNode[], opts: ShowOpts = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchInterval: false, staleTime: Infinity } } });
  if (opts.seed) qc.setQueryData(siteKey(opts.seed.makeId), opts.seed);
  const tree = (o: ShowOpts): ReactNode => {
    const body = (
      <QueryClientProvider client={qc}>
        {frames.map((f) => (
          // Frames are tab stops on the canvas (FrameLayer), followed by what comes after them.
          <div key={f.id} data-testid={`maker-frame-${f.id}`} tabIndex={0} />
        ))}
        <button type="button" data-testid="after-frames">
          next
        </button>
        <Overlay
          canvasId="c1"
          doc={createCanvasDoc()}
          frames={frames}
          childrenOf={new Map(Object.entries(o.kids ?? {}))}
          selected={new Set(o.selected ?? [])}
          zoom={o.zoom ?? 0.5}
          {...(o.view ? { view: o.view } : {})}
        />
      </QueryClientProvider>
    );
    return o.caps ? <AgentCapabilityProvider capabilities={o.caps}>{body}</AgentCapabilityProvider> : body;
  };
  const view = render(tree(opts));
  return { qc, ...view, again: (o: Partial<ShowOpts>) => view.rerender(tree({ ...opts, ...o })) };
}

afterEach(() => {
  cleanup();
  __resetAgentStores();
  __resetFrameStarts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("site overlay, review fixes", () => {
  it("B1/B3: the card on a rev-0 draft of this frame sends the draft as the start target; a draft of another frame gets no card", async () => {
    stubFetch(() => ({ body: site(0) }));
    const bodies: { context: AgentContext }[] = [];
    const real = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (String(url).endsWith("/api/agent/chat")) bodies.push(JSON.parse(String(init!.body)));
        return real(url, init);
      }),
    );
    const off = registerCanvasChat("c1", () => live);
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(0) });
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "A site for a spring drop" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.context.siteStart).toEqual({ frameId: "f1", makeId: MAKE });
    off();

    cleanup();
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(0, { frameId: "f9" }) });
    expect(screen.queryByTestId("site-start-card-f1")).toBeNull();
  });

  it("B4: Build on the bar asks; a quick second press is not the yes; Escape closes the question; a later yes builds the rev shown", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const edited = site(2, { versions: [version(2, "edit"), version(1, "build")] });
    const { calls } = stubFetch((c) => (c.method === "POST" ? { body: { state: site(3), version: version(3, "build") } } : { body: edited }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: edited, kids: { f1: [kid(frame("f1"))] } });
    const build = () => screen.getByTestId("site-bar-build-f1");
    await act(async () => void fireEvent.click(build()));
    expect(build().textContent).toBe("Replace 1 edit?");
    await act(async () => void fireEvent.click(build())); // the same gesture (two places pressed at once)
    expect(posts(calls, "/site/build")).toHaveLength(0);
    fireEvent.keyDown(build(), { key: "Escape" });
    expect(build().textContent).toBe("Build again");
    await act(async () => void fireEvent.click(build()));
    now += 1_000;
    await act(async () => void fireEvent.click(build()));
    await waitFor(() => expect(posts(calls, "/site/build")).toHaveLength(1));
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "canvas", expectRev: 2 });
  });

  it("B5: a card start on a rev-0 draft with no layers disables the bar's Build until the run ends", async () => {
    const { calls, chat } = stubFetch(() => ({ body: site(0) }));
    const off = registerCanvasChat("c1", () => live);
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(0) });
    expect((screen.getByTestId("site-bar-build-f1") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "A site for a spring drop" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    await waitFor(() => expect(screen.queryByTestId("site-start-card-f1")).toBeNull());
    expect((screen.getByTestId("site-bar-build-f1") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("site-bar-build-f1"));
    expect(posts(calls, "/site/build")).toHaveLength(0);
    await act(async () => {
      chat.push(`{"type":"done","conversationId":"${CONV}","answer":"Here is a plan"}`);
      chat.close();
    });
    await waitFor(() => expect((screen.getByTestId("site-bar-build-f1") as HTMLButtonElement).disabled).toBe(false));
    off();
  });

  it("W6: a make this frame does not own, or one that is gone, shows Unavailable and no commands", async () => {
    stubFetch(() => ({ body: site(1, { canvasId: "c9" }) }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1, { canvasId: "c9" }) });
    expect(screen.getByTestId("site-bar-unavailable-f1").textContent).toBe("Unavailable");
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-open-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-export-f1")).toBeNull();

    cleanup();
    stubFetch(() => ({ status: 404, body: { error: "not found" } }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"] });
    await screen.findByTestId("site-bar-unavailable-f1");
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();

    // A cached rev and then a definitive refusal: the cached data does not keep Open full or Export on the bar.
    cleanup();
    stubFetch(() => ({ status: 404, body: { error: "not found" } }));
    const { qc } = show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(2) });
    expect(screen.getByTestId("site-bar-open-f1")).toBeTruthy();
    void qc.refetchQueries({ queryKey: siteKey(MAKE) }); // the seeded state is fresh; ask again and get the refusal
    await screen.findByTestId("site-bar-unavailable-f1");
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-open-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-export-f1")).toBeNull();

    // A frame with layers that shows Built when the refusal comes: the toggle stays, so Source is one press away.
    cleanup();
    stubFetch(() => ({ status: 404, body: { error: "not found" } }));
    const layered = show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(2), kids: { f1: [kid(frame("f1"))] } });
    fireEvent.click(screen.getByTestId("site-bar-built-f1"));
    void layered.qc.refetchQueries({ queryKey: siteKey(MAKE) });
    await screen.findByTestId("site-bar-unavailable-f1");
    expect(screen.getByTestId("site-bar-built-f1").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("site-bar-source-f1"));
    expect(screen.queryByTestId("site-bar-built-f1")).toBeNull(); // Source again; a gone make offers no Built view
    setFrameBuiltView("f1", false);
  });

  it("W7: an error is drawn only while its frame is in view, and as a small marker that opens it when the frame is small", async () => {
    stubFetch((c) => (c.method === "POST" ? { status: 500, body: { error: "the store is down" } } : { body: site(1) }));
    const { again } = show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1), kids: { f1: [kid(frame("f1"))] }, view: { left: -100, top: -100, right: 3000, bottom: 2000 } });
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-build-f1")));
    await screen.findByTestId("site-frame-error-f1");
    again({ view: { left: 5000, top: 5000, right: 8000, bottom: 7000 }, selected: [] });
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();
    again({ view: { left: -100, top: -100, right: 30000, bottom: 20000 }, zoom: 0.1, selected: [] });
    const marker = screen.getByTestId("site-frame-error-compact-f1");
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();
    expect(marker.getAttribute("aria-label")).toContain("the store is down");
    fireEvent.click(marker);
    expect(marker.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("site-frame-error-f1").textContent).toContain("the store is down");
  });

  it("W8/W9: the compact control leaves an adjacent frame above clear and keeps its menu off the resize handles", () => {
    stubFetch(() => ({ body: site(1) }));
    // A frame 200 world px (16 screen px at 8 %) above f1, where the control used to sit.
    const above = frame("f0", { left: 720, top: -500, width: 1440, height: 600, makeType: "ad", presetId: "ad-square" });
    show([frame("f1", { makeId: MAKE }), above], { selected: ["f1"], seed: site(1), zoom: 0.08 });
    const bar = screen.getByTestId("site-bar-f1");
    expect(bar.dataset.side).not.toBe("above");
    expect(screen.getByTestId("site-bar-tie-f1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("site-bar-more-f1"));
    expect(screen.getByTestId("site-bar-menu-f1")).toBeTruthy();
  });

  it("W10: the bar follows its frame in the Tab order, and Export puts focus back on the menu toggle", async () => {
    stubFetch((c) => (c.method === "POST" ? { body: { rev: 1, folder: "/x/export/site-r1", files: ["index.html"], bytes: 10 } } : { body: site(1) }));
    show([frame("f1", { makeId: MAKE }), frame("f2", { left: 4000 })], { selected: ["f1"], seed: site(1), zoom: 0.25 });
    const own = screen.getByTestId("maker-frame-f1");
    const more = screen.getByTestId("site-bar-more-f1");
    own.focus();
    fireEvent.keyDown(own, { key: "Tab" });
    expect(document.activeElement).toBe(more);
    fireEvent.keyDown(more, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(own);
    more.focus();
    fireEvent.keyDown(more, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f2"));

    fireEvent.click(more);
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-export-f1")));
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);
  });

  it("W11: a frame 576 x 360 on screen gets the compact card, since the full card (about 394 px) would not fit", () => {
    show([frame("f1")], { selected: ["f1"], zoom: 0.4 });
    expect(screen.getByTestId("site-start-card-f1").dataset.compact).toBe("true");
    expect(screen.queryByTestId("site-start-starter-0")).toBeNull();
  });

  it.each([
    { agent: false, generation: false, authorityKey: "member" },
    { agent: true, generation: false, authorityKey: "operator" },
  ])("W13: Google mode ($authorityKey) mounts no site controls", (caps) => {
    stubFetch(() => ({ body: site(1) }));
    show([frame("f1", { makeId: MAKE }), frame("f2", { left: 4000 })], { selected: ["f1"], seed: site(1), caps });
    expect(screen.queryByTestId("site-frame-overlay")).toBeNull();
    expect(screen.queryByTestId("site-bar-f1")).toBeNull();
  });

  it("W14: a build_site that went elsewhere is a problem on this frame; one that built this frame clears the start", async () => {
    const { chat } = stubFetch(() => ({ body: site(1) }));
    const off = registerCanvasChat("c1", () => live);
    show([frame("f1")], { selected: ["f1"] });
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "A site for a spring drop" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    await act(async () => {
      chat.push(`{"type":"tool_call","callId":"k1","name":"build_site","input":{}}`);
      chat.push(`{"type":"tool_result","callId":"k1","name":"build_site","ok":true,"summary":"built","error":null}`);
      chat.push(`{"type":"done","conversationId":"${CONV}","answer":"Built"}`);
      chat.close();
    });
    // The chat says it built, but this frame holds no make.
    const alert = await screen.findByTestId("site-frame-error-f1");
    expect(alert.textContent).toContain("The canvas chat built a site, but not into this frame.");
    // The frame now holds the make at rev 1: built, and the start is done.
    cleanup();
    const linked = frame("f1", { makeId: MAKE });
    show([linked], { selected: [], seed: site(1) });
    await waitFor(() => expect(frameStart("c1", "f1")).toBeNull());
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();
    off();
  });

  it("NIT: the bar's buttons grow to 44 px on a coarse pointer", () => {
    stubFetch(() => ({ body: site(1) }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1), kids: { f1: [kid(frame("f1"))] } });
    for (const id of ["site-bar-build-f1", "site-bar-export-f1", "site-bar-ask-f1"]) {
      expect(screen.getByTestId(id).className).toContain("pointer-coarse:h-11");
      expect(screen.getByTestId(id).className).toContain("pointer-coarse:min-w-11");
    }
  });
  it.each([
    { caps: { agent: false, generation: false, authorityKey: "member" }, result: "no-chat" },
    { caps: { agent: true, generation: false, authorityKey: "operator" }, result: "sent" },
  ])("W13: the canvas chat takes starts only where it is mounted ($caps.authorityKey: $result)", async ({ caps, result }) => {
    const { CanvasAgentLayer } = await import("@/agent-ui/CanvasAgentLayer");
    const { startInFrame } = await import("@/maker/site/start");
    stubFetch(() => ({ body: {} }));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const doc = createCanvasDoc();
    render(
      <QueryClientProvider client={qc}>
        <AgentCapabilityProvider capabilities={caps}>
          <CanvasAgentLayer canvasId="c1" doc={doc} nodes={[]} selectedNodeIds={[]} viewport={{ x: 0, y: 0, zoom: 1 }} />
        </AgentCapabilityProvider>
      </QueryClientProvider>,
    );
    expect(startInFrame({ canvasId: "c1", frameId: "f1", text: "A site for a spring drop" })).toBe(result);
    doc.destroy();
  });
});

describe("S3b-1 frame bar (decisions 11 and 13)", () => {
  const SPEC = { title: "Drop", lang: "en", mode: "static", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<h1>Hi</h1>" }] }] } as unknown as SiteState["spec"];
  const synced = site(2, { spec: SPEC, versions: [{ ...version(2, "edit"), specSync: true }, { ...version(1, "build"), specSync: true }] });

  it("a site built from frames shows Build again (stored description, no question) and Replace from canvas (asks with the count)", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { calls } = stubFetch((c) => (c.method === "POST" ? { body: { state: site(3, { spec: SPEC }), version: version(3, "build") } } : { body: synced }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, kids: { f1: [kid(frame("f1"))] } });
    const replace = () => screen.getByTestId("site-bar-replace-f1");
    expect(screen.getByTestId("site-bar-build-f1").textContent).toBe("Build again");
    expect(replace().textContent).toBe("Replace from canvas");
    await act(async () => void fireEvent.click(replace()));
    expect(replace().textContent).toBe("Replace 1 edit?");
    expect(screen.getByTestId("site-bar-build-f1").textContent).toBe("Build again");
    now += 1_000;
    await act(async () => void fireEvent.click(replace()));
    await waitFor(() => expect(posts(calls, "/site/build")).toHaveLength(1));
    expect(posts(calls, "/site/build")[0]!.body).toEqual({ source: "canvas", expectRev: 2 });
  });

  it("fix-FRAMEBAR2: a frame wide enough for the full bar with Replace keeps the full bar, Replace on it, no compact control", () => {
    stubFetch(() => ({ body: synced }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, kids: { f1: [kid(frame("f1"))] } }); // 720 screen px
    expect(screen.getByTestId("site-bar-f1").hasAttribute("data-compact")).toBe(false);
    expect(screen.queryByTestId("site-bar-more-f1")).toBeNull();
    expect(screen.getByTestId("site-bar-f1").contains(screen.getByTestId("site-bar-replace-f1"))).toBe(true);
  });

  it("fix-FRAMEBAR2: a frame between the plain minimum and the minimum with Replace folds into the Site control; without Replace it stays full", async () => {
    const zoom = 500 / 1440; // 500 screen px: above the 440 px minimum, below it plus the Replace button
    stubFetch(() => ({ body: synced }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, kids: { f1: [kid(frame("f1"))] }, zoom });
    expect(screen.getByTestId("site-bar-f1").hasAttribute("data-compact")).toBe(true);
    expect(screen.queryByTestId("site-bar-replace-f1")).toBeNull();
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-more-f1")));
    expect(screen.getByTestId("site-bar-menu-f1").contains(screen.getByTestId("site-bar-replace-f1"))).toBe(true);

    cleanup();
    stubFetch(() => ({ body: synced }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, zoom }); // no layers: no Replace
    expect(screen.getByTestId("site-bar-f1").hasAttribute("data-compact")).toBe(false);
  });

  it("a frame without layers (a spec-built site) has no Replace from canvas", () => {
    stubFetch(() => ({ body: synced }));
    show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced });
    expect(screen.queryByTestId("site-bar-replace-f1")).toBeNull();
  });

  it("a needs_rebuild refusal draws the named state on the frame with its one action, which rebuilds the stored description", async () => {
    const { calls } = stubFetch((c) =>
      c.url.endsWith("/site/edit")
        ? { status: 409, body: { error: "This version cannot be edited in place: …", code: "needs_rebuild" } }
        : c.method === "POST"
          ? { body: { state: site(3, { spec: SPEC }), version: version(3, "build") } }
          : { body: synced },
    );
    const { qc } = show([frame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced });
    const { siteController } = await import("@/maker/site/controller");
    await act(async () => void (await siteController(qc).run(MAKE, { kind: "edit", edits: [{ op: "text", page: "index", stashId: "s1", text: "x" }] })));
    const card = await screen.findByTestId("site-frame-error-f1");
    expect(card.textContent).toContain("This version cannot be edited in place");
    expect(screen.getByTestId("site-frame-error-action-f1").textContent).toBe("Rebuild from the stored description");
    await act(async () => void fireEvent.click(screen.getByTestId("site-frame-error-action-f1")));
    await waitFor(() => expect(posts(calls, "/site/build").map((c) => c.body)).toEqual([{ source: "spec", spec: SPEC, expectRev: 2 }]));
  });
});
