import { createCanvasDoc } from "@stash/doc";
import type { GenEstimate, GenJob, StashItem } from "@stash/schema";
import { FIXTURES } from "@stash/schema/fixtures";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentConnections } from "@/agent-ui/AgentConnections";
import { CanvasAgentLayer } from "@/agent-ui/CanvasAgentLayer";
import { announcement, Part } from "@/agent-ui/ChatPanel";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { GenerationPlaceholder } from "@/agent-ui/GenerationPlaceholder";
import { ItemActions } from "@/library/ItemDetail";
import { itemIsRemixable } from "@/agent-ui/ItemAgentActions";
import { GlobalAgentDock } from "@/agent-ui/GlobalAgentDock";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { SelectionAgentActions } from "@/agent-ui/SelectionAgentActions";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetKeys, keyTiming } from "@/agent-ui/key-state";
import { __resetAgentStores } from "@/agent-ui/store";
import { clearSelection, selection } from "@/library/stores";
import { estimateOf, fixture, ITEM_ID, jobOf, json, mockFetch, ndjson } from "./helpers";
import { node } from "./layer";

const motionPref = vi.hoisted(() => ({ reduce: false }));
vi.mock("motion/react", async (orig) => ({ ...(await orig<typeof import("motion/react")>()), useReducedMotion: () => motionPref.reduce }));

const IMAGE = FIXTURES.image;
const VIDEO = FIXTURES.video;
const BARE_VIDEO: StashItem = { ...FIXTURES.video, id: "fx-video-bare", payload: { ...FIXTURES.video.payload, poster: null } };
const FONT = FIXTURES["font-family"];
const pollMs = keyTiming.pollMs;

beforeEach(() => {
  __resetAgentStores();
  sessionStorage.clear();
  localStorage.clear();
  __resetKeys();
  resetGenOptionsCache();
  clearSelection();
  motionPref.reduce = false;
  keyTiming.pollMs = 20;
});
afterEach(() => {
  cleanup();
  keyTiming.pollMs = pollMs;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  act(() => selection.set({ active: false, ids: [] }));
});

function setupLibrary(items: StashItem[], ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (const it of items) client.setQueryData(["item", it.id], it);
  return render(<QueryClientProvider client={client}>{ui}<GlobalAgentDock /></QueryClientProvider>);
}
const chatRoutes = () => ({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(fixture("chat-run.ndjson")) });

describe("library dock, item/selection actions, accessibility, and capabilities", () => {
  it("Ask pins item or selection context, Remix checks eligibility, runs estimate->generate->link, and resumes after reload", async () => {
    expect([IMAGE, VIDEO, BARE_VIDEO, FONT].map(itemIsRemixable)).toEqual([true, true, false, false]);
    const f1 = mockFetch(chatRoutes());
    setupLibrary([IMAGE], <ItemActions item={IMAGE} phone={false} file={null} />);
    expect(screen.queryByTestId("agent-dock")).toBeNull();
    // Capsule is hidden (inert) while item view is open; Ask opens the dock over it
    expect(!!screen.getByTestId("agent-pill").closest("[inert]")).toBe(true);
    fireEvent.click(screen.getByTestId("item-ask"));
    const dock = await screen.findByTestId("agent-dock");
    expect(!!screen.getByTestId("agent-pill").closest("[inert]")).toBe(false);
    expect(within(dock).getByTestId("agent-context").textContent).toMatch(/item/i);
    fireEvent.change(within(dock).getByTestId("agent-composer"), { target: { value: "What font is this?" } });
    fireEvent.keyDown(within(dock).getByTestId("agent-composer"), { key: "Enter" });
    await waitFor(() => expect(f1.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f1.find("POST", "/api/agent/chat")[0]!.body as { context: unknown }).context).toMatchObject({ surface: "item", itemIds: [IMAGE.id] });
    cleanup();
    __resetAgentStores();

    // Library dock rest capsule visible on grid, hidden with item open, restored when closed
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }) });
    const view = setupLibrary([IMAGE], <ItemActions item={IMAGE} phone={false} file={null} />);
    expect(!!screen.getByTestId("agent-pill").closest("[inert]")).toBe(true);
    view.rerender(<QueryClientProvider client={new QueryClient()}><GlobalAgentDock /></QueryClientProvider>);
    expect(!!screen.getByTestId("agent-pill").closest("[inert]")).toBe(false);
    cleanup();

    // Selection Ask + Remix eligibility
    const f2 = mockFetch(chatRoutes());
    setupLibrary([IMAGE, FONT], <SelectionAgentActions itemIds={[IMAGE.id, FONT.id]} />);
    expect(screen.queryByTestId("remix-button")).toBeNull();
    fireEvent.click(screen.getByTestId("selection-ask"));
    const d2 = await screen.findByTestId("agent-dock");
    fireEvent.change(within(d2).getByTestId("agent-composer"), { target: { value: "Compare" } });
    fireEvent.keyDown(within(d2).getByTestId("agent-composer"), { key: "Enter" });
    await waitFor(() => expect(f2.find("POST", "/api/agent/chat")).toHaveLength(1));
    expect((f2.find("POST", "/api/agent/chat")[0]!.body as { context: unknown }).context).toMatchObject({ surface: "library", itemIds: [IMAGE.id, FONT.id] });
    cleanup();
    for (const [items, shown] of [[[IMAGE], true], [[IMAGE, VIDEO], true], [[BARE_VIDEO], false], [[], false]] as const) {
      mockFetch({});
      setupLibrary([...items], <SelectionAgentActions itemIds={items.length ? items.map((i) => i.id) : ["u_unknown"]} />);
      expect(!!screen.queryByTestId("remix-button")).toBe(shown);
      cleanup();
    }

    // Remix prompt -> estimate -> run -> link + resume across reload
    let polls = 0;
    const f3 = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: [{ itemId: IMAGE.id, part: null, title: IMAGE.title, rightsUse: "educational", commercialUse: false }] }) }),
      "POST /api/generate": () => json({ job: jobOf({ mode: "remix" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: polls++ ? "success" : "in_progress" }) }),
    });
    setupLibrary([IMAGE], <ItemActions item={IMAGE} phone={false} file={null} />);
    fireEvent.click(screen.getByTestId("item-more"));
    fireEvent.click(screen.getByTestId("remix-button"));
    fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    const confirm = await screen.findByTestId("estimate-confirm");
    expect(f3.find("POST", "/api/generate")).toHaveLength(0);
    await waitFor(() => expect(document.activeElement).toBe(within(confirm).getByTestId("estimate-cancel")));
    expect(within(confirm).getAllByTestId("estimate-media")).toHaveLength(1);
    expect(f3.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ mode: "remix", prompt: "at dusk", sources: [{ itemId: IMAGE.id, part: null }] });
    fireEvent.click(within(confirm).getByTestId("estimate-run"));
    expect((await screen.findByTestId("generation-open", {}, { timeout: 4000 })).getAttribute("href")).toBe(`/i/${ITEM_ID}`);
    cleanup();
    __resetKeys();
    sessionStorage.clear();

    const key = "a_" + "5".repeat(32);
    let reloaded = false;
    const f4 = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => Promise.reject(new Error("lost")),
      [`GET /api/generate/${key}`]: () => json({ key: reloaded ? { status: "job", job: jobOf({ approvalKey: key, status: "success", mode: "remix" }) } : { status: "unknown" } }),
    });
    selection.set({ active: true, ids: [IMAGE.id] });
    setupLibrary([IMAGE], <SelectionAgentActions itemIds={[IMAGE.id]} />);
    fireEvent.click(screen.getByTestId("remix-button"));
    fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    await screen.findByTestId("estimate-confirm");
    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("held"));
    cleanup();
    __resetKeys();
    keyTiming.pollMs = 20;
    clearSelection();
    reloaded = true;
    setupLibrary([IMAGE], null);
    expect((await screen.findByTestId("generation-open")).getAttribute("href")).toBe(`/i/${ITEM_ID}`);
    expect(f4.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("controls have testids + accessible names, confirm modal Escape/outside-click, announcement, and capabilities gating", async () => {
    const CONTROLS = "button,a[href],input,textarea,select,[role=switch]";
    const unnamed = (el: Element) => !(el.getAttribute("aria-label") || el.getAttribute("title") || (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.closest("label")?.textContent || el.textContent)?.trim();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/generate/estimate": () => json({ estimate: estimateOf({ allowed: false, reason: "Cap reached." }) }) });
    setupLibrary([IMAGE], <><button data-testid="elsewhere">elsewhere</button><ItemActions item={IMAGE} phone={false} file={null} /></>);
    fireEvent.click(screen.getByTestId("item-more"));
    fireEvent.click(screen.getByTestId("remix-button"));
    expect(screen.getByTestId("remix-prompt").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.change(screen.getByTestId("remix-prompt-input"), { target: { value: "x" } });
    fireEvent.click(screen.getByTestId("remix-continue"));
    await screen.findByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-confirm").hasAttribute("data-hotkey-boundary")).toBe(true);
    fireEvent.click(screen.getByTestId("item-ask"));
    await screen.findByTestId("agent-dock");
    const controls = [...document.body.querySelectorAll(CONTROLS)];
    expect(controls.filter((el) => !el.getAttribute("data-testid"))).toEqual([]);
    expect(controls.filter(unnamed)).toEqual([]);
    fireEvent.pointerDown(screen.getByTestId("elsewhere"));
    await waitFor(() => expect(screen.queryByTestId("estimate-confirm")).toBeNull());
    expect(document.activeElement).toBe(screen.getByTestId("item-more"));
    cleanup();

    // EstimateConfirm modal Escape + announcement
    const onCancel = vi.fn();
    render(<><button data-testid="outside">outside</button><EstimateConfirm estimate={estimateOf()} title="Generate" onRun={() => {}} onCancel={onCancel} /></>);
    expect(screen.getByTestId("estimate-confirm").getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(screen.getByTestId("estimate-cancel"));
    screen.getByTestId("outside").focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).not.toHaveBeenCalled();
    screen.getByTestId("estimate-run").focus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    const base = { id: "a", role: "assistant" as const, model: null, provider: null, inspiration: null, error: null };
    expect([announcement({ ...base, status: "running", parts: [{ kind: "text", text: "I", open: true }] } as never), announcement({ ...base, status: "done", parts: [{ kind: "text", text: "Done.", open: false }] } as never), announcement({ ...base, status: "stopped", error: "Stopped.", parts: [] } as never)]).toEqual(["", "Done.", "Stopped."]);
    cleanup();

    // Capabilities gating across library, canvas, and inert historical estimate
    for (const caps of [{ agent: false, generation: false, authorityKey: "member" }, { agent: true, generation: false, authorityKey: "operator" }, { agent: true, generation: true, authorityKey: null }]) {
      mockFetch({});
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      qc.setQueryData(["item", IMAGE.id], IMAGE);
      render(<QueryClientProvider client={qc}><AgentCapabilityProvider capabilities={caps}><ItemActions item={IMAGE} phone={false} file={null} /><SelectionAgentActions itemIds={[IMAGE.id]} /><GlobalAgentDock /></AgentCapabilityProvider></QueryClientProvider>);
      expect([!!screen.queryByTestId("item-ask"), !!screen.queryByTestId("selection-ask"), screen.queryAllByTestId("remix-button").length]).toEqual([caps.agent, caps.agent, caps.generation ? 2 : 0]);
      cleanup();
    }
    const f = mockFetch({});
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }), doc = createCanvasDoc();
    const cProps = { canvasId: "fixture", doc, nodes: [node("one"), node("two")], selectedNodeIds: ["one", "two"], viewport: { x: 640, y: 400, zoom: 1 } };
    const member = { agent: false, generation: false, authorityKey: "member" }, operator = { agent: true, generation: false, authorityKey: "operator" };
    const v = render(<QueryClientProvider client={qc}><AgentCapabilityProvider capabilities={member} key="m"><CanvasAgentLayer {...cProps} /></AgentCapabilityProvider></QueryClientProvider>);
    expect([screen.queryByTestId("agent-dock-toggle"), !!screen.queryByTestId("inspo-get-direction")]).toEqual([null, true]);
    v.rerender(<QueryClientProvider client={qc}><AgentCapabilityProvider capabilities={operator} key="o"><CanvasAgentLayer {...cProps} /></AgentCapabilityProvider></QueryClientProvider>);
    fireEvent.click(screen.getByTestId("agent-dock-toggle"));
    expect([!!screen.queryByTestId("agent-composer"), screen.queryByTestId("agent-image-toggle"), screen.queryByTestId("agent-loop-toggle")]).toEqual([true, null, null]);
    v.unmount(); doc.destroy();
    const fHist = mockFetch({});
    render(<AgentCapabilityProvider capabilities={operator}><Part part={{ kind: "estimate", callId: "fx", estimate: estimateOf(), request: { mode: "generate", prompt: "fx", sources: [] } }} live={false} /></AgentCapabilityProvider>);
    expect([!!screen.queryByTestId("agent-estimate-card"), screen.queryByTestId("agent-estimate-run"), screen.queryByTestId("gen-level"), fHist.calls.length]).toEqual([true, null, null, 0]);
  });
});

describe("RemixPopover draft/race safety and GenerationPlaceholder", () => {
  type Body = { model?: string; resolution?: string; quality?: string; prompt?: string };
  let keys = 0;
  const priced = (b: Body, over: Partial<GenEstimate> = {}) => estimateOf({ model: b.model ?? "mock-image-1", resolution: b.resolution ?? "1k", quality: b.quality ?? null, aspect: "1:1", sourceCount: 0, credits: 2, livePrice: true, ...over });
  const renderRemix = (ids = ["u_a"]) => {
    const client = new QueryClient();
    const inv = vi.spyOn(client, "invalidateQueries");
    render(<QueryClientProvider client={client}>{ids.map((id) => <div key={id} data-testid={`card-${id}`}><RemixPopover sources={[{ itemId: id, part: null }]} placement="down" /></div>)}</QueryClientProvider>);
    return () => inv.mock.calls.some(([f]) => JSON.stringify(f?.queryKey) === JSON.stringify(["inbox"]));
  };
  const openEst = async (id: string, text: string) => {
    const card = within(screen.getByTestId(`card-${id}`));
    fireEvent.click(card.getByTestId("remix-button"));
    fireEvent.change(await card.findByTestId("remix-prompt-input"), { target: { value: text } });
    fireEvent.click(card.getByTestId("remix-continue"));
  };

  it("keeps a newer draft when an older remix finishes, runs the priced prompt, and refreshes replaced/recovered remixes", async () => {
    let finished = false;
    mockFetch({ "POST /api/generate/estimate": (c) => json({ estimate: priced(c.body as Body) }), "POST /api/generate": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }, 202), "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: finished ? "success" : "in_progress" }) }) });
    const refreshed1 = renderRemix();
    await openEst("u_a", "make it blue");
    fireEvent.click(await screen.findByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
    fireEvent.click(screen.getByTestId("remix-button"));
    fireEvent.change(await screen.findByTestId("remix-prompt-input"), { target: { value: "now make it green" } });
    finished = true;
    await waitFor(() => expect(refreshed1()).toBe(true), { timeout: 4000 });
    expect((screen.getByTestId("remix-prompt-input") as HTMLTextAreaElement).value).toBe("now make it green");
    cleanup();
    __resetKeys(); keyTiming.pollMs = 20;

    let answer!: () => void;
    const gate = new Promise<void>((r) => (answer = r));
    const f = mockFetch({ "POST /api/generate/estimate": async (c) => (await gate, json({ estimate: priced(c.body as Body) })), "POST /api/generate": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }, 202), "GET /api/generate/*": () => json({ job: jobOf({ mode: "remix", status: "in_progress" }) }) });
    renderRemix();
    await openEst("u_a", "red background");
    const area = screen.getByTestId("remix-prompt-input") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "blue background" } });
    const shown = area.value;
    await act(async () => answer());
    fireEvent.click(await screen.findByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect((f.find("POST", "/api/generate")[0]!.body as Body).prompt).toBe(shown);
    cleanup();
    __resetKeys(); keyTiming.pollMs = 20;

    // Replaced record still refreshes even after poll failures recover
    const timing = { backoffMs: keyTiming.backoffMs, maxBackoffMs: keyTiming.maxBackoffMs };
    keyTiming.backoffMs = 20; keyTiming.maxBackoffMs = 40;
    try {
      let phase: "running" | "failing" | "done" = "running", failed = 0;
      const keyed = (b: Body) => priced(b, { approvalKey: "a_" + (++keys).toString(16).padStart(32, "0") } as Partial<GenEstimate>);
      const job = (status: GenJob["status"]) => jobOf({ mode: "remix", status });
      mockFetch({
        "POST /api/generate/estimate": (c) => json({ estimate: keyed(c.body as Body) }),
        "POST /api/generate": () => json({ job: job("in_progress") }, 202),
        "GET /api/generate/*": () => (phase === "failing" ? (failed++, json({ error: "unavailable" }, 503)) : json({ job: job(phase === "done" ? "success" : "in_progress") })),
      });
      const refreshed2 = renderRemix(["u_a", "u_b"]);
      await openEst("u_a", "make it blue");
      fireEvent.click(await screen.findByTestId("estimate-run"));
      await waitFor(() => expect(within(screen.getByTestId("card-u_b")).getByTestId("generation-status").getAttribute("data-phase")).toBe("running"));
      await openEst("u_b", "make it gold");
      await within(screen.getByTestId("card-u_b")).findByTestId("estimate-confirm");
      phase = "failing";
      await waitFor(() => expect(failed).toBeGreaterThanOrEqual(keyTiming.lostAfter + 1), { timeout: 4000 });
      phase = "done";
      await waitFor(() => expect(refreshed2()).toBe(true), { timeout: 4000 });
    } finally { Object.assign(keyTiming, timing); }
  });

  it("GenerationPlaceholder renders shimmer, respects reduced motion, and translates error codes", () => {
    const { rerender } = render(<GenerationPlaceholder node={node("ph1", { genStatus: "initiated", genJobId: "g_fedcba9876543210fedcba9876543210" })} />);
    expect([screen.getByTestId("generation-placeholder-ph1").getAttribute("aria-label"), !!screen.queryByTestId("generation-shimmer")]).toEqual(["Generating image", true]);
    motionPref.reduce = true;
    rerender(<GenerationPlaceholder node={node("ph1", { genStatus: "in_progress" })} />);
    expect(screen.queryByTestId("generation-shimmer")).toBeNull();
    rerender(<GenerationPlaceholder node={node("ph1", { genStatus: "failure", genError: "provider_credits" })} />);
    expect(screen.getByTestId("generation-error").textContent).toBe("The image provider is out of credits");
    expect(screen.getByTestId("generation-placeholder-ph1").textContent).not.toContain("provider_credits");
    rerender(<GenerationPlaceholder node={node("ph1", { genStatus: "failure", genError: null })} />);
    expect(screen.getByTestId("generation-error").textContent).toBe("The generation failed");
  });
});

describe("AgentConnections token persistence and serialized polling", () => {
  const conn = (id: string) => ({ id, name: id, kind: "mcp", scope: { type: "canvas", canvasId: "cv" }, expires: Date.now() + 3600_000, lastSeen: null });

  it("keeps shown-once token across unrelated revoke, revoke error, and re-click; clears only when own connection is revoked", async () => {
    let list = [conn("older")], failRevoke = false;
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ connections: list });
      const b = JSON.parse(String(init.body));
      if (b.action === "create") { list = [...list, conn("fresh")]; return Response.json({ token: "tok-secret-value", connection: conn("fresh") }); }
      if (failRevoke) return Response.json({ error: "Revoke failed" }, { status: 500 });
      list = list.filter((c) => c.id !== b.id);
      return Response.json({});
    }));
    render(<AgentConnections initialCanvas="cv" />);
    const create = await screen.findByRole("button", { name: /Create connection/ });
    await waitFor(() => expect(create.hasAttribute("disabled")).toBe(false));
    fireEvent.click(create);
    await screen.findByLabelText("Connection token");

    // Selected kind re-click + failed revoke + revoking older all keep token
    fireEvent.click(screen.getByRole("button", { pressed: true }));
    expect(screen.queryByLabelText("Connection token")).not.toBeNull();
    failRevoke = true;
    fireEvent.click(screen.getByRole("button", { name: "Revoke older" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await screen.findByText("Revoke failed");
    expect(screen.queryByLabelText("Connection token")).not.toBeNull();
    failRevoke = false;
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm revoke" })).toBeNull());
    expect(screen.queryByLabelText("Connection token")).not.toBeNull();
    // Revoking fresh clears token
    fireEvent.click(await screen.findByRole("button", { name: "Revoke fresh" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm revoke" }));
    await waitFor(() => expect(screen.queryByLabelText("Connection token")).toBeNull());
  });

  it("serializes slow/stalled polls, aborts on unmount, and never overlaps polls on create", async () => {
    vi.useFakeTimers();
    const slowGet = vi.fn(() => new Promise<Response>((done) => setTimeout(() => done(Response.json({ connections: [conn("slow")] })), 2000)));
    vi.stubGlobal("fetch", slowGet);
    render(<AgentConnections initialCanvas="cv" />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
    expect(screen.getByText("slow")).toBeTruthy();
    expect(slowGet.mock.calls.length).toBeLessThanOrEqual(6);
    cleanup();

    let list = [conn("older")], open = 0, most = 0, gets = 0;
    vi.stubGlobal("fetch", vi.fn((_u: string, init?: RequestInit) => {
      if (init?.method === "POST") { list = [...list, conn("fresh")]; return Promise.resolve(Response.json({ token: "tok", connection: conn("fresh") })); }
      gets += 1; open += 1; most = Math.max(most, open);
      const first = gets === 1;
      return new Promise<Response>((done, fail) => {
        const end = () => { open -= 1; };
        init?.signal?.addEventListener("abort", () => { end(); fail(new DOMException("aborted", "AbortError")); });
        if (!first) setTimeout(() => { end(); done(Response.json({ connections: list })); }, 1000);
      });
    }));
    const view = render(<AgentConnections initialCanvas="cv" />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(15_000)));
    expect(screen.getByText("older")).toBeTruthy();
    await act(async () => void (await vi.advanceTimersByTimeAsync(600)));
    fireEvent.click(screen.getByRole("button", { name: /Create connection/ }));
    await act(async () => void (await vi.advanceTimersByTimeAsync(5_000)));
    expect(screen.getByText("fresh")).toBeTruthy();
    expect(most).toBe(1);
    view.unmount();
    expect(open).toBe(0);
  });
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
