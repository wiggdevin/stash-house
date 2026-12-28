import { createCanvasDoc } from "@stash/doc";
import { AGENT_MESSAGE_MAX, type AgentContext, type FrameNode, type NativeNode, type SiteState, type SiteVersion } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider, type AgentCapabilities } from "@/agent-ui/capabilities";
import { __resetAgentStores } from "@/agent-ui/store";
import { MAKER_OVERLAYS } from "@/maker/registry";
import { siteController } from "@/maker/site/controller";
import { setFrameBuiltView } from "@/maker/site/frame-view";
import { Overlay } from "@/maker/site/overlay";
import { frameStart, registerCanvasChat, startInFrame } from "@/maker/site/start";
import { siteKey } from "@/maker/site/useSite";
import { controlledBody, ndjson } from "../../agent/ui/helpers";
import { HOME_PAGE, jsonRes, makeQc, resetSiteUi, siteFrame, siteStateOf, siteVer } from "./ui-helpers";

const MAKE = `m_${"a".repeat(32)}`, CONV = `c_${"0".repeat(32)}`;
const kid = (f: FrameNode) => ({ id: `${f.id}-t`, type: "text", parentId: f.id }) as unknown as NativeNode;
const ver = (rev: number, kind: SiteVersion["kind"], extra: Partial<SiteVersion> = {}) =>
  siteVer(rev, { kind, source: kind === "build" ? "canvas" : null, ...extra });
const site = (rev: number, extra: Partial<SiteState> = {}) =>
  siteStateOf(MAKE, "f1", { title: "Drop", rev, pages: rev ? HOME_PAGE : [], versions: rev ? [ver(rev, "build")] : [], ...extra });
const live = { surface: "canvas", selectedNodeIds: ["f1"], itemIds: [], viewport: { x: 0, y: 0, zoom: 0.5 }, visible: { x: 0, y: 0, width: 2000, height: 1200 } } as AgentContext;

type Call = { url: string; method: string; body: unknown };
function stubFetch(siteAnswer: (c: Call) => { status?: number; body: unknown } | Promise<never>) {
  const calls: Call[] = [], chat = controlledBody();
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
    calls.push(call);
    if (call.url.endsWith("/api/agent/chat")) return ndjson(chat.body);
    const r = await siteAnswer(call);
    return jsonRes(r.body, r.status ?? 200);
  }));
  return { calls, chat };
}
const posts = (calls: Call[], path: string) => calls.filter((c) => c.method === "POST" && c.url.endsWith(path));

const more = () => screen.getByTestId("site-bar-more-f1");
const openMenu = () => { if (more().getAttribute("aria-expanded") === "false") fireEvent.click(more()); };

type ShowOpts = { selected?: string[]; zoom?: number; kids?: Record<string, NativeNode[]>; seed?: SiteState; view?: { left: number; top: number; right: number; bottom: number }; caps?: AgentCapabilities };
function show(frames: FrameNode[], opts: ShowOpts = {}) {
  const qc = makeQc();
  if (opts.seed) qc.setQueryData(siteKey(opts.seed.makeId), opts.seed);
  const tree = (o: ShowOpts): ReactNode => {
    const body = (
      <QueryClientProvider client={qc}>
        {frames.map((f) => <div key={f.id} data-testid={`maker-frame-${f.id}`} tabIndex={0} />)}
        <button type="button" data-testid="after-frames">next</button>
        <Overlay canvasId="c1" doc={createCanvasDoc()} frames={frames} childrenOf={new Map(Object.entries(o.kids ?? {}))} selected={new Set(o.selected ?? [])} zoom={o.zoom ?? 0.5} {...(o.view ? { view: o.view } : {})} />
      </QueryClientProvider>
    );
    return o.caps ? <AgentCapabilityProvider capabilities={o.caps}>{body}</AgentCapabilityProvider> : body;
  };
  const view = render(tree(opts));
  return { qc, ...view, again: (o: Partial<ShowOpts>) => view.rerender(tree({ ...opts, ...o })) };
}

afterEach(() => { __resetAgentStores(); resetSiteUi(); });

describe("site overlay", () => {
  it("registers overlay, shows bar for single selected site frame, ignores multi-select, locked, and other make types", () => {
    expect(MAKER_OVERLAYS.find((o) => o.id === "site")?.Overlay).toBe(Overlay);
    stubFetch(() => ({ body: site(1) }));
    const a = siteFrame("f1", { makeId: MAKE }), b = siteFrame("f2", { left: 2400 });
    const { again } = show([a, b], { selected: ["f1"], seed: site(1), kids: { f1: [kid(a)] } });
    const bar = screen.getByRole("toolbar", { name: "Site Site f1" });
    expect(bar.hasAttribute("data-hotkey-boundary")).toBe(true);
    expect(screen.getByTestId("site-bar-build-f1").textContent).toBe("Build again");
    expect(more().getAttribute("aria-label")).toBe("Site actions for Site f1");
    openMenu();
    expect(screen.getByTestId("site-bar-open-f1").getAttribute("href")).toContain(`/makes/site/${MAKE}`);
    expect(screen.getByTestId("site-bar-export-f1")).toBeTruthy();
    expect(screen.getByTestId("site-bar-ask-f1")).toBeTruthy();
    for (const id of ["site-bar-build-f1", "site-bar-export-f1", "site-bar-ask-f1"]) {
      expect(screen.getByTestId(id).className).toContain("pointer-coarse:min-h-11");
    }
    expect(screen.getByTestId("site-bar-built-f1").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByTestId("site-bar-built-f1"));
    expect(screen.getByTestId("site-bar-built-f1").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByTestId("site-bar-f2")).toBeNull();
    again({ selected: ["f1", "f2"] });
    expect(screen.queryByRole("toolbar")).toBeNull();

    cleanup();
    show([siteFrame("f1", { makeId: MAKE, locked: true })], { selected: ["f1"], seed: site(1) });
    openMenu();
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    expect(screen.queryByTestId("site-bar-ask-f1")).toBeNull();
    expect(screen.getByTestId("site-bar-locked-f1").textContent).toBe("Locked");
    expect(screen.getByTestId("site-bar-open-f1")).toBeTruthy();
    cleanup();
    show([siteFrame("f3", { locked: true })], { selected: ["f3"] });
    expect(screen.queryByTestId("site-start-card-f3")).toBeNull();
    cleanup();
    const { container } = render(<QueryClientProvider client={makeQc()}><Overlay canvasId="c1" doc={createCanvasDoc()} frames={[siteFrame("f1", { makeType: "ad", presetId: "ad-square" })]} childrenOf={new Map()} selected={new Set(["f1"])} zoom={1} /></QueryClientProvider>);
    expect(container.innerHTML).toBe("");
  });

  it("keeps one primary on the wide bar and every other action in one menu; Escape closes it and returns focus", () => {
    stubFetch(() => ({ body: site(1) }));
    const pages = [...HOME_PAGE, { path: "about", title: "About", file: "about.html" }], seed = site(1, { pages });
    const view = show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed, kids: { f1: [kid(siteFrame("f1"))] } });
    const bar = screen.getByTestId("site-bar-f1");
    expect([...bar.querySelectorAll("button")].map((b) => b.dataset.testid)).toEqual(["site-bar-build-f1", "site-bar-source-f1", "site-bar-built-f1", "site-bar-more-f1"]);
    fireEvent.click(screen.getByTestId("site-bar-built-f1"));
    expect([...bar.querySelectorAll("button")].map((b) => b.dataset.testid)).toEqual(["site-bar-interact-f1", "site-bar-source-f1", "site-bar-built-f1", "site-bar-more-f1"]);
    openMenu();
    const menu = screen.getByTestId("site-bar-menu-f1");
    expect([...menu.querySelectorAll<HTMLElement>("button, a, select")].map((b) => b.dataset.testid)).toEqual(
      ["build", "replace", "page", "devices", "show-pages", "open", "export", "ask"].map((id) => `site-bar-${id}-f1`));
    fireEvent.keyDown(screen.getByTestId("site-bar-ask-f1"), { key: "Escape" });
    expect(screen.queryByTestId("site-bar-menu-f1")).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f1"));

    openMenu();
    fireEvent.pointerDown(screen.getByTestId("site-bar-source-f1"));
    expect(screen.getByTestId("site-bar-menu-f1")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("after-frames"));
    expect(screen.queryByTestId("site-bar-menu-f1")).toBeNull();

    view.again({ view: { left: 0, top: -200, right: 3000, bottom: 1000 } });
    openMenu();
    expect(parseFloat(screen.getByTestId("site-bar-menu-f1").style.maxHeight)).toBeLessThan(600);
    expect(screen.getByTestId("site-bar-menu-f1").style.right).toBe("0px");
    view.again({ view: { left: 1340, top: -200, right: 4000, bottom: 1000 } });
    expect(screen.getByTestId("site-bar-menu-f1").style.right).toBe("-238px"); // 50 px of frame on screen, less the 64 px rail
    setFrameBuiltView("f1", false);
  });

  it("folds bar when narrow/small, handles Escape, Tab order, Export refocus, and tie-line placement", async () => {
    stubFetch((c) => (c.method === "POST" ? { body: { rev: 1, folder: "/x/export/site-r1", files: ["index.html"], bytes: 10 } } : { body: site(1) }));
    show([siteFrame("f1", { makeId: MAKE }), siteFrame("f2", { left: 4000 })], { selected: ["f1"], seed: site(1), zoom: 0.2 });
    const own = screen.getByTestId("maker-frame-f1"), toggle = screen.getByTestId("site-bar-more-f1");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    own.focus();
    fireEvent.keyDown(own, { key: "Tab" }); expect(document.activeElement).toBe(toggle);
    fireEvent.keyDown(toggle, { key: "Tab", shiftKey: true }); expect(document.activeElement).toBe(own);
    toggle.focus();
    fireEvent.keyDown(toggle, { key: "Tab" }); expect(document.activeElement).toBe(screen.getByTestId("maker-frame-f2"));

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.keyDown(screen.getByTestId("site-bar-build-f1"), { key: "Escape" });
    expect(document.activeElement).toBe(own);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    fireEvent.click(screen.getByTestId("site-bar-ask-f1"));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-export-f1")));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle);

    cleanup();
    const above = siteFrame("f0", { left: 720, top: -500, width: 1440, height: 600, makeType: "ad", presetId: "ad-square" });
    show([siteFrame("f1", { makeId: MAKE }), above], { selected: ["f1"], seed: site(1), zoom: 0.08 });
    expect(screen.getByTestId("site-bar-f1").dataset.side).not.toBe("above");
    expect(screen.getByTestId("site-bar-tie-f1")).toBeTruthy();
    fireEvent.click(screen.getByTestId("site-bar-more-f1"));
    expect(screen.getByTestId("site-bar-menu-f1")).toBeTruthy();
  });

  it("shows start card variants by screen size (full, compact, hint) and starts via canvas chat", async () => {
    show([siteFrame("f1")], { selected: ["f1"], zoom: 0.15 });
    expect(screen.queryByTestId("site-start-card-f1")).toBeNull();
    expect(screen.getByTestId("site-start-hint-f1")).toBeTruthy();
    cleanup();
    for (const zoom of [0.239, 0.4]) {
      show([siteFrame("f1")], { selected: ["f1"], zoom });
      expect(screen.getByTestId("site-start-card-f1").dataset.compact).toBe("true");
      expect(screen.queryByTestId("site-start-starter-0")).toBeNull();
      cleanup();
    }

    const { calls } = stubFetch(() => ({ body: site(0) }));
    const off = registerCanvasChat("c1", () => live);
    show([siteFrame("f1")], { selected: ["f1"] });
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
    fireEvent.click(screen.getByTestId("site-start-starter-1"));
    const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
    expect(field.value).toBe("A portfolio home page with a short intro and a grid of projects");
    fireEvent.keyDown(field, { key: "Enter" });
    const chatReq = calls.find((c) => c.url.endsWith("/api/agent/chat"))?.body as { message: string; context: AgentContext };
    expect(chatReq.message).toBe("A portfolio home page with a short intro and a grid of projects");
    expect(chatReq.context.selectedNodeIds).toEqual(["f1"]);
    await waitFor(() => expect(screen.queryByTestId("site-start-card-f1")).toBeNull());
    expect(screen.getByTestId("site-frame-progress-f1")).toBeTruthy();
    off();
  });

  it("B1/B3/B5/W14: rev-0 draft target, busy lockout, elsewhere-build error, and built start cleanup", async () => {
    const { calls, chat } = stubFetch(() => ({ body: site(0) }));
    const off = registerCanvasChat("c1", () => live);
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(0) });
    expect((screen.getByTestId("site-bar-build-f1") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "A site for a spring drop" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    expect((calls.find((c) => c.url.endsWith("/api/agent/chat"))?.body as { context: AgentContext }).context.siteStart).toEqual({ frameId: "f1", makeId: MAKE });
    await waitFor(() => expect(screen.queryByTestId("site-start-card-f1")).toBeNull());
    expect((screen.getByTestId("site-bar-build-f1") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("site-bar-build-f1"));
    expect(posts(calls, "/site/build")).toHaveLength(0);
    await act(async () => { chat.push(`{"type":"done","conversationId":"${CONV}","answer":"Here is a plan"}`); chat.close(); });
    await waitFor(() => expect((screen.getByTestId("site-bar-build-f1") as HTMLButtonElement).disabled).toBe(false));

    cleanup();
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(0, { frameId: "f9" }) });
    expect(screen.queryByTestId("site-start-card-f1")).toBeNull();

    cleanup();
    __resetAgentStores();
    const s2 = stubFetch(() => ({ body: site(1) }));
    show([siteFrame("f1")], { selected: ["f1"] });
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "A site for a spring drop" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    await act(async () => {
      s2.chat.push(`{"type":"tool_call","callId":"k1","name":"build_site","input":{}}`);
      s2.chat.push(`{"type":"tool_result","callId":"k1","name":"build_site","ok":true,"summary":"built","error":null}`);
      s2.chat.push(`{"type":"done","conversationId":"${CONV}","answer":"Built"}`);
      s2.chat.close();
    });
    expect((await screen.findByTestId("site-frame-error-f1")).textContent).toContain("The canvas chat built a site, but not into this frame.");
    cleanup();
    show([siteFrame("f1", { makeId: MAKE })], { selected: [], seed: site(1) });
    await waitFor(() => expect(frameStart("c1", "f1")).toBeNull());
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();
    off();
  });

  it("B4/W6/W7: rebuild confirm arming, 409 refresh & dismiss, unavailable binding, culled/compact error", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const edited = site(2, { versions: [ver(2, "edit"), ver(1, "build")] });
    const { calls } = stubFetch((c) => (c.method === "POST" ? { body: { state: site(3), version: ver(3, "build") } } : { body: edited }));
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: edited, kids: { f1: [kid(siteFrame("f1"))] } });
    const build = () => screen.getByTestId("site-bar-build-f1");
    await act(async () => void fireEvent.click(build()));
    expect(build().textContent).toBe("Replace 1 edit?");
    await act(async () => void fireEvent.click(build()));
    expect(posts(calls, "/site/build")).toHaveLength(0);
    fireEvent.keyDown(build(), { key: "Escape" });
    expect(build().textContent).toBe("Build again");
    await act(async () => void fireEvent.click(build()));
    now += 1_000;
    await act(async () => void fireEvent.click(build()));
    await waitFor(() => expect(posts(calls, "/site/build")[0]?.body).toEqual({ source: "canvas", expectRev: 2 }));

    cleanup();
    stubFetch((c) => (c.method === "POST" ? { status: 409, body: { error: "Someone changed this site first" } } : { body: site(1) }));
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1), kids: { f1: [kid(siteFrame("f1"))] } });
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-build-f1")));
    const alert = await screen.findByTestId("site-frame-error-f1");
    await waitFor(() => expect(alert.textContent).toContain("The site changed. The newest version (rev 1) is loaded now"));
    fireEvent.click(screen.getByTestId("site-frame-error-dismiss-f1"));
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();

    cleanup();
    stubFetch((c) => (c.method === "POST" ? { status: 500, body: { error: "the store is down" } } : { body: site(1) }));
    const { again } = show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1), kids: { f1: [kid(siteFrame("f1"))] }, view: { left: -100, top: -100, right: 3000, bottom: 2000 } });
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-build-f1")));
    await screen.findByTestId("site-frame-error-f1");
    again({ view: { left: 5000, top: 5000, right: 8000, bottom: 7000 }, selected: [] });
    expect(screen.queryByTestId("site-frame-error-f1")).toBeNull();
    again({ view: { left: -100, top: -100, right: 30000, bottom: 20000 }, zoom: 0.1, selected: [] });
    const marker = screen.getByTestId("site-frame-error-compact-f1");
    expect(marker.getAttribute("aria-label")).toContain("the store is down");
    fireEvent.click(marker);
    expect(screen.getByTestId("site-frame-error-f1").textContent).toContain("the store is down");

    cleanup();
    stubFetch(() => ({ status: 404, body: { error: "not found" } }));
    const layered = show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(2), kids: { f1: [kid(siteFrame("f1"))] } });
    fireEvent.click(screen.getByTestId("site-bar-built-f1"));
    void layered.qc.refetchQueries({ queryKey: siteKey(MAKE) });
    await screen.findByTestId("site-bar-unavailable-f1");
    openMenu();
    expect(screen.queryByTestId("site-bar-open-f1")).toBeNull();
    expect(screen.getByTestId("site-bar-built-f1").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("site-bar-source-f1"));
    expect(screen.queryByTestId("site-bar-built-f1")).toBeNull();
    setFrameBuiltView("f1", false);
    cleanup();
    stubFetch(() => ({ body: site(1, { canvasId: "c9" }) }));
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1, { canvasId: "c9" }) });
    expect(screen.getByTestId("site-bar-unavailable-f1").textContent).toBe("Unavailable");
    openMenu();
    expect(screen.queryByTestId("site-bar-build-f1")).toBeNull();
  });

  it.each([
    { agent: false, generation: false, authorityKey: "member" },
    { agent: true, generation: false, authorityKey: "operator" },
  ])("W13: Google mode ($authorityKey) mounts no site controls", (caps) => {
    stubFetch(() => ({ body: site(1) }));
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: site(1), caps });
    expect(screen.queryByTestId("site-frame-overlay")).toBeNull();
  });

  it.each([
    { caps: { agent: false, generation: false, authorityKey: "member" }, result: "no-chat" },
    { caps: { agent: true, generation: false, authorityKey: "operator" }, result: "sent" },
  ])("W13: canvas chat accepts starts only where mounted ($caps.authorityKey)", async ({ caps, result }) => {
    const { CanvasAgentLayer } = await import("@/agent-ui/CanvasAgentLayer");
    stubFetch(() => ({ body: {} }));
    const doc = createCanvasDoc();
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AgentCapabilityProvider capabilities={caps}><CanvasAgentLayer canvasId="c1" doc={doc} nodes={[]} selectedNodeIds={[]} viewport={{ x: 0, y: 0, zoom: 1 }} /></AgentCapabilityProvider></QueryClientProvider>);
    expect(startInFrame({ canvasId: "c1", frameId: "f1", text: "A site for a spring drop" })).toBe(result);
    doc.destroy();
  });
});

describe("S3b-1 frame bar and prompt length/refusal preservation", () => {
  const SPEC = { title: "Drop", lang: "en", mode: "static", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<h1>Hi</h1>" }] }] } as unknown as SiteState["spec"];
  const synced = site(2, { spec: SPEC, versions: [ver(2, "edit", { specSync: true }), ver(1, "build", { specSync: true })] });

  it("Replace from canvas, fold threshold, and needs_rebuild frame action", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { calls } = stubFetch((c) => (c.method === "POST" ? { body: { state: site(3, { spec: SPEC }), version: ver(3, "build") } } : { body: synced }));
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, kids: { f1: [kid(siteFrame("f1"))] } });
    expect(screen.getByTestId("site-bar-f1").hasAttribute("data-compact")).toBe(false);
    openMenu();
    const replace = () => screen.getByTestId("site-bar-replace-f1");
    await act(async () => void fireEvent.click(replace()));
    expect(replace().textContent).toBe("Replace 1 edit?");
    now += 1_000;
    await act(async () => void fireEvent.click(replace()));
    await waitFor(() => expect(posts(calls, "/site/build")[0]?.body).toEqual({ source: "canvas", expectRev: 2 }));
    expect(screen.queryByTestId("site-bar-menu-f1")).toBeNull();

    cleanup();
    const zoom = 319 / 1440;
    stubFetch(() => ({ body: synced }));
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, kids: { f1: [kid(siteFrame("f1"))] }, zoom });
    expect(screen.getByTestId("site-bar-f1").hasAttribute("data-compact")).toBe(true);
    await act(async () => void fireEvent.click(screen.getByTestId("site-bar-more-f1")));
    expect(screen.getByTestId("site-bar-menu-f1").contains(screen.getByTestId("site-bar-replace-f1"))).toBe(true);
    cleanup();
    show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced, zoom: 320 / 1440 });
    expect(screen.getByTestId("site-bar-f1").hasAttribute("data-compact")).toBe(false);
    openMenu();
    expect(screen.queryByTestId("site-bar-replace-f1")).toBeNull();

    cleanup();
    const s2 = stubFetch((c) => c.url.endsWith("/site/edit") ? { status: 409, body: { error: "This version cannot be edited in place: …", code: "needs_rebuild" } } : c.method === "POST" ? { body: { state: site(3, { spec: SPEC }), version: ver(3, "build") } } : { body: synced });
    const { qc } = show([siteFrame("f1", { makeId: MAKE })], { selected: ["f1"], seed: synced });
    await act(async () => void (await siteController(qc).run(MAKE, { kind: "edit", edits: [{ op: "text", page: "index", stashId: "s1", text: "x" }] })));
    expect((await screen.findByTestId("site-frame-error-f1")).textContent).toContain("This version cannot be edited in place");
    await act(async () => void fireEvent.click(screen.getByTestId("site-frame-error-action-f1")));
    await waitFor(() => expect(posts(s2.calls, "/site/build").map((c) => c.body)).toEqual([{ source: "spec", spec: SPEC, expectRev: 2 }]));
  });

  it("enforces AGENT_MESSAGE_MAX code points, preserves text on server/local refusal, and clears on accepted start", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    const off = registerCanvasChat("c1", () => live);
    show([siteFrame("f1")], { selected: ["f1"] });
    const field = screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement;
    const sendBtn = screen.getByTestId("site-start-send-f1") as HTMLButtonElement;
    const atLimit = "s".repeat(AGENT_MESSAGE_MAX - 1) + "😀";
    fireEvent.change(field, { target: { value: atLimit } });
    expect(screen.getByTestId("site-start-limit-f1").getAttribute("role")).toBe("status");
    expect(sendBtn.disabled).toBe(false);
    const overLimit = "s".repeat(AGENT_MESSAGE_MAX) + "😀";
    fireEvent.change(field, { target: { value: overLimit } });
    expect(screen.getByTestId("site-start-limit-f1").getAttribute("role")).toBe("alert");
    expect(sendBtn.disabled).toBe(true);
    fireEvent.keyDown(field, { key: "Enter" });
    fireEvent.submit(screen.getByTestId("site-start-card-f1"));
    expect(startInFrame({ canvasId: "c1", frameId: "f1", text: overLimit })).toBe("too-long");
    expect(fetchSpy).not.toHaveBeenCalled();
    off();
    cleanup(); __resetAgentStores();

    for (const [status, code, prompt] of [[400, "bad_input", "Seasonal archive"], [409, "busy", "Print studio"], [500, "agent_error", "Exhibition"]] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => new Response(`${JSON.stringify({ type: "error", code, message: "err" })}\n`, { status, headers: { "content-type": "application/x-ndjson" } })));
      const stop = registerCanvasChat("c1", () => live);
      show([siteFrame("f1")], { selected: ["f1"] });
      fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: prompt } });
      fireEvent.click(screen.getByTestId("site-start-send-f1"));
      expect(((await screen.findByTestId("site-start-field-f1")) as HTMLTextAreaElement).value).toBe(prompt);
      stop(); __resetAgentStores(); resetSiteUi();
    }
    show([siteFrame("f1")], { selected: ["f1"] });
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "Keep me" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    expect(screen.getByTestId("site-start-note-f1").textContent).toContain("not available");
    expect((screen.getByTestId("site-start-field-f1") as HTMLTextAreaElement).value).toBe("Keep me");
    cleanup(); __resetAgentStores();

    const { chat } = stubFetch(() => ({ body: {} }));
    const stop = registerCanvasChat("c1", () => live);
    show([siteFrame("f1")], { selected: ["f1"] });
    fireEvent.change(screen.getByTestId("site-start-field-f1"), { target: { value: "Summer pop-up" } });
    fireEvent.click(screen.getByTestId("site-start-send-f1"));
    await waitFor(() => expect(screen.queryByTestId("site-start-card-f1")).toBeNull());
    await act(async () => { chat.push(`{"type":"done","conversationId":"${CONV}","answer":"Planned"}`); chat.close(); });
    expect(((await screen.findByTestId("site-start-field-f1")) as HTMLTextAreaElement).value).toBe("");
    stop();
  });
});
