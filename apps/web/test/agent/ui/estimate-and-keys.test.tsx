import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import type { FrameNode, GenEstimate, GenJob, GenKeyStatus } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part, TurnView } from "@/agent-ui/ChatPanel";
import { GenerationStatus } from "@/agent-ui/GenerationStatus";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { hydrateCanvas, keyState, keyTiming, readKey, startKey, watchKey } from "@/agent-ui/key-state";
import { __resetRunAll, trackJob } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { applyEvent, type AssistantTurn } from "@/agent-ui/thread";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { controlledBody, deferred, estimateOf, fixture, jobOf, json, MOCK_OPTIONS, mockFetch, ndjson, type Call } from "./helpers";
import { renderLayer } from "./layer";

const FRAME = "0193a5b2-0000-7000-8000-000000000001", KEY = "a_" + "d".repeat(32), K1 = "a_" + "1".repeat(32);
const REQ = { mode: "generate" as const, prompt: "a desert road", sources: [], canvas: { canvasId: "main", frameId: FRAME }, model: "mock-image-1", resolution: "2k" };
const EXPIRED = "This estimate expired. Ask for a new one in the chat.";
const NOT_CONFIRMED = "Not confirmed. It may have started. Checking…";
const LOST_POLL = "Not confirmed. It may still be generating. Checking…";
const hex = (p: string, i: number) => p + i.toString(16).padStart(32, "0");
const keyOf = (i: number) => hex("a_", i + 1), jobIdOf = (i: number) => hex("g_", i + 1);
const frameOf = (i: number) => `0193a5b2-0000-7000-8000-${String(i + 1).padStart(12, "0")}`;
const indexOf = (id: string) => parseInt(id.slice(2), 16) - 1;
const OFFLINE = () => Promise.reject(new TypeError("fetch failed"));
const down = () => json({ error: "down" }, 503);
const stored = estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, width: 2048, height: 1152, approvalKey: KEY, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false, name: "Shot 1" } });
const histPart = { kind: "estimate" as const, callId: "c1", estimate: stored, request: REQ, frameRequest: REQ };
const doneJob: GenJob = jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null } });

const turn = (n: number, over: (i: number) => Partial<GenEstimate> = () => ({})): AssistantTurn => ({
  id: "t1", role: "assistant", status: "done", model: null, provider: null, inspiration: null, error: null,
  parts: Array.from({ length: n }, (_, i) => ({
    kind: "estimate" as const, callId: `c${i}`,
    estimate: estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, width: 2048, height: 1152, approvalKey: keyOf(i), frame: { id: frameOf(i), width: 1920, height: 1080, crop: false, smaller: false }, ...over(i) }),
    frameRequest: { mode: "generate" as const, prompt: `shot ${i + 1}`, sources: [], canvas: { canvasId: "main", frameId: frameOf(i) }, model: "mock-image-1", resolution: "2k" },
  })),
});

function server(o: { left?: number; status?: (i: number) => GenKeyStatus | undefined; end?: (i: number) => Partial<GenJob>; open?: () => boolean; post?: (i: number) => Response | undefined; preflight?: (sig: AbortSignal | null) => Promise<void> | undefined; net?: { post?: (i: number) => boolean; key?: (i: number) => boolean; job?: (i: number) => boolean } } = {}) {
  const made = new Set<number>();
  const job = (i: number): GenJob => jobOf({ id: jobIdOf(i), frameId: frameOf(i), canvasId: "main", approvalKey: keyOf(i), credits: 2, ...(o.open?.() ? { status: "in_progress" } : { status: "success", landing: { placed: true, reason: null }, ...o.end?.(i) }) });
  const f = mockFetch({
    "GET /api/generate/options": async (c) => { await o.preflight?.(c.signal); return json({ options: MOCK_OPTIONS, cap: { spentToday: 4, dailyCap: 4 + (o.left ?? 100) } }); },
    "POST /api/generate": (c) => {
      const i = indexOf((c.body as { approved: { key: string } }).approved.key), refused = o.post?.(i);
      if (refused) return refused;
      made.add(i);
      return o.net?.post?.(i) ? OFFLINE() : json({ job: { ...job(i), status: "initiated", landing: undefined } }, 202);
    },
    "GET /api/generate/*": (c) => {
      const id = c.url.split("/").pop()!.split("?")[0]!, i = indexOf(id);
      if (id.startsWith("g_")) return o.net?.job?.(i) ? OFFLINE() : json({ job: job(i) });
      if (o.net?.key?.(i)) return OFFLINE();
      return made.has(i) ? json({ key: { status: "job", job: job(i) } }) : json({ key: o.status?.(i) ?? { status: "unused" } });
    },
  });
  return { ...f, made, starts: () => f.find("POST", "/api/generate").map((c) => (c.body as { approved: { key: string } }).approved.key) };
}

const reset = () => { cleanup(); vi.unstubAllGlobals(); __resetAgentStores(); __resetRunAll(); Object.assign(keyTiming, { pollMs: 20, backoffMs: 20, maxBackoffMs: 40, retryMs: 20 }); resetGenOptionsCache(); localStorage.clear(); };
beforeEach(reset);
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const control = () => screen.queryByTestId("agent-run-all");
const summary = () => screen.queryByTestId("agent-run-all-summary")?.textContent;
const cardAt = (i = 0) => screen.getAllByTestId("agent-estimate-card")[i]!;
const statusOf = (i = 0) => within(cardAt(i)).queryByTestId("agent-estimate-status")?.textContent ?? "";
const runOf = (i = 0) => within(cardAt(i)).queryByTestId("agent-estimate-run");
const offered = (el: HTMLElement) => ["agent-estimate-run", "agent-estimate-new", "gen-level"].filter((id) => within(el).queryByTestId(id));
const frameLayerProps = (frame: FrameNode) => ({ frames: [frame], childrenOf: new Map(), selected: new Set<string>(), zoom: 0.5, view: { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }, editingId: null, dropTargetId: null, guides: [], onNodeDown: () => {}, onResizeDown: () => {}, onEditText: () => {}, onCommitText: () => {}, onCancelEdit: () => {} });

describe("estimate frame cards & untitled media", () => {
  it.each([
    ["fits", { width: 2048, height: 1152, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false } }, "mock · Mock image · 2K · 16:9 · 2048 × 1152 px", "Lands in the frame (1920 × 1080)."],
    ["cropped", { aspect: "4:5", width: 1638, height: 2048, frame: { id: FRAME, width: 1000, height: 1400, crop: true, smaller: false } }, "mock · Mock image · 2K · 4:5 · 1638 × 2048 px", "Lands in the frame (1000 × 1400), cropped: the picture is 4:5 and the frame is not."],
    ["smaller", { resolution: "4k", width: 4096, height: 2304, frame: { id: FRAME, width: 7680, height: 4320, crop: false, smaller: true } }, "mock · Mock image · 4K · 16:9 · 4096 × 2304 px", "Lands in the frame (7680 × 4320), smaller than the frame."],
    ["named + remote about", { provider: "higgsfield", width: 2048, height: 1152, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false, name: "Shot 2" } }, "higgsfield · Mock image · 2K · 16:9 · about 2048 × 1152 px", "Lands in Shot 2 (1920 × 1080)."],
  ] as const)("renders %s frame estimate copy", async (_, over, choice, frameText) => {
    mockFetch({});
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, ...over }), request: REQ }} live />);
    const el = cardAt(0);
    await within(el).findByTestId("gen-level");
    expect(within(el).getByTestId("agent-estimate-choice").textContent).toBe(choice);
    expect(within(el).getByTestId("agent-estimate-frame").textContent).toBe(frameText);
  });

  it("runs frameRequest, reports unplaced/sizeNote/canvas-vs-frame, wraps 429 refusal, and says 'an untitled item'", async () => {
    const key = "a_" + "c".repeat(32), reason = `made, not placed: frame ${FRAME} is not on this canvas`;
    const f = mockFetch({
      "POST /api/generate": () => json({ job: jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", landing: { placed: false, reason } }) }),
    });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate: estimateOf({ ...stored, approvalKey: key }), frameRequest: REQ }} live />);
    await waitFor(() => expect(runOf()?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(runOf()!);
    await waitFor(() => expect(statusOf()).toBe(`Made, not placed: frame ${FRAME} is not on this canvas. It is in the library.`), { timeout: 4000 });
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ canvas: { canvasId: "main", frameId: FRAME }, approved: { key } });

    // sizeNote on frame vs canvas + 429 wrapping in card and status pill
    reset();
    const msg429 = "4 generations are already running; start this one when one finishes";
    mockFetch({
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "job", job: { ...doneJob, provider: "higgsfield", sizeNote: "asked 2048 × 1152 px, received 2000 × 1000 px" } } }),
      [`GET /api/generate/${K1}`]: () => json({ key: { status: "job", job: jobOf({ id: jobIdOf(9), approvalKey: K1, status: "success", canvasId: "main", frameId: null, landing: { placed: true, reason: null }, sizeNote: "received 2752" }) } }),
      "POST /api/generate": () => json({ error: msg429 }, 429),
    });
    render(<>
      <Part part={histPart} live={false} />
      <Part part={{ kind: "estimate", callId: "c2", estimate: estimateOf({ approvalKey: K1 }), request: { ...REQ, canvas: { canvasId: "main" } } }} live={false} />
      <Part part={{ kind: "estimate", callId: "c3", estimate: estimateOf({ approvalKey: "a_" + "e".repeat(32) }), frameRequest: REQ }} live />
      <GenerationStatus flow={{ phase: "error", message: msg429 }} where="canvas" onDismiss={() => {}} />
    </>);
    await waitFor(() => expect(statusOf(0)).toBe("Placed in the frame (asked 2048 × 1152 px, received 2000 × 1000 px)"));
    expect(cardAt(0).textContent).toContain("Frame kept at 1920 × 1080");
    expect((await screen.findByText(/received 2752/)).textContent).toMatch(/^Placed on the canvas/);
    fireEvent.click(runOf(2)!);
    await waitFor(() => expect(statusOf(2)).toBe(msg429));
    for (const el of [within(cardAt(2)).getByTestId("agent-estimate-status"), within(screen.getByTestId("generation-status")).getByText(msg429)]) {
      expect(el.classList.contains("whitespace-normal")).toBe(true);
    }

    // Untitled media says 'an untitled item'
    reset();
    const body = controlledBody();
    mockFetch({ "GET /api/agent/conversations": () => json({ conversations: [] }), "POST /api/agent/chat": () => ndjson(body.body) });
    renderLayer();
    fireEvent.click(screen.getByTestId("agent-dock-toggle")); await screen.findByTestId("agent-dock");
    fireEvent.change(screen.getByTestId("agent-composer"), { target: { value: "Remix it" } });
    fireEvent.keyDown(screen.getByTestId("agent-composer"), { key: "Enter" });
    await act(async () => { for (const l of fixture("chat-run.ndjson").trim().split("\n")) body.push(l.replace('"title":"Blue hour","rightsUse"', '"title":"  ","rightsUse"')); body.close(); });
    const txt = (await screen.findByTestId("agent-estimate-card")).textContent ?? "";
    expect(txt).toContain("Sends an untitled item");
    expect(txt).not.toContain("img_1");
  });

  it("handles history cards (job/unused/unknown/replaced/unreadable/no-key), V-03 409 flows, chained replaces, and visibility refresh", async () => {
    for (const [keyStatus, want] of [
      [{ status: "job" as const, job: doneJob }, "Placed in the frame (mock provider: a placeholder, not a real image)"],
      [{ status: "unknown" as const }, EXPIRED],
      [{ status: "replaced" as const }, EXPIRED],
    ] as const) {
      reset();
      const f = mockFetch({ [`GET /api/generate/${KEY}`]: () => json({ key: keyStatus }) });
      render(<Part part={histPart} live={false} />);
      await waitFor(() => expect(statusOf()).toBe(want));
      expect(offered(cardAt())).toEqual([]);
      expect(f.find("POST", "/api/generate")).toHaveLength(0);
    }

    // History unused runs with its key; no-key expires; live->history does not re-read
    reset();
    const f = mockFetch({ [`GET /api/generate/${KEY}`]: () => json({ key: { status: "unused" } }), "POST /api/generate": () => json({ job: doneJob }, 202) });
    render(<Part part={histPart} live={false} />);
    await waitFor(() => expect(runOf()?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(runOf()!);
    await waitFor(() => expect(f.find("POST", "/api/generate")[0]?.body).toMatchObject({ approved: { key: KEY } }));

    reset(); mockFetch({});
    render(<Part part={{ ...histPart, estimate: { ...stored, approvalKey: undefined } }} live={false} />);
    expect(statusOf()).toBe(EXPIRED);

    // Chained replaces: 409 unused -> reprice replaces KEY with K1 -> 429 -> Check price replaces K1
    reset(); let runs = 0;
    const f2 = mockFetch({
      "POST /api/generate": () => (++runs === 1 ? json({ error: "changed", code: "estimate_changed" }, 409) : json({ error: "cap", code: "daily_cap" }, 429)),
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "unused" } }),
      "POST /api/generate/estimate": () => json({ estimate: { ...stored, approvalKey: f2.find("POST", "/api/generate/estimate").length === 1 ? K1 : hex("a_", 2) } }),
    });
    render(<Part part={histPart} live />);
    await within(cardAt()).findByTestId("gen-level");
    fireEvent.click(runOf()!);
    await waitFor(() => expect(f2.find("POST", "/api/generate/estimate")).toHaveLength(1));
    expect((f2.find("POST", "/api/generate/estimate")[0]!.body as { replaces?: string }).replaces).toBe(KEY);
    await waitFor(() => expect(runOf()?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(runOf()!);
    await waitFor(() => expect(runOf()?.textContent).toBe("Check price"));
    fireEvent.click(runOf()!);
    await waitFor(() => expect(f2.find("POST", "/api/generate/estimate")).toHaveLength(2));
    expect((f2.find("POST", "/api/generate/estimate")[1]!.body as { replaces?: string }).replaces).toBe(K1);

    // V-03: 409 on reprice with replaced -> expired; with unreadable -> not confirmed then job
    reset(); let up = false;
    mockFetch({ "POST /api/generate/estimate": () => json({ error: "retired" }, 409), [`GET /api/generate/${KEY}`]: () => (up ? json({ key: { status: "job", job: doneJob } }) : down()) });
    render(<Part part={histPart} live />);
    await within(cardAt()).findByTestId("gen-level");
    fireEvent.change(within(cardAt()).getByTestId("gen-level"), { target: { value: "0" } });
    await waitFor(() => expect(statusOf()).toBe(NOT_CONFIRMED), { timeout: 3000 });
    up = true;
    await waitFor(() => expect(statusOf()).toMatch(/^Placed in the frame/), { timeout: 3000 });

    // Background visibility refresh: skips 16m old & offscreen; retires Run when another client used key
    reset();
    const kOld = hex("a_", 7), kVis = hex("a_", 6), kUsed = hex("a_", 4);
    const getOld = vi.fn(() => json({ key: { status: "unused" } })), getVis = vi.fn(() => json({ key: { status: "unused" } }));
    mockFetch({ [`GET /api/generate/${kOld}`]: getOld, [`GET /api/generate/${kVis}`]: getVis, [`GET /api/generate/${kUsed}`]: () => json({ key: { status: "job", job: jobOf({ approvalKey: kUsed, status: "success" }) } }) });
    let intersect!: (v: boolean) => void;
    vi.stubGlobal("IntersectionObserver", class { constructor(cb: (e: { isIntersecting: boolean }[]) => void) { intersect = (v) => cb([{ isIntersecting: v }]); } observe() {} disconnect() {} });
    render(<>
      <Part part={{ kind: "estimate", callId: "o", estimate: estimateOf({ approvalKey: kOld, issuedAt: Date.now() - 16 * 60_000 }), frameRequest: REQ }} live />
      <Part part={{ kind: "estimate", callId: "v", estimate: estimateOf({ approvalKey: kVis, issuedAt: Date.now() }), frameRequest: REQ }} live />
    </>);
    fireEvent.focus(window);
    expect(getOld).not.toHaveBeenCalled(); expect(getVis).not.toHaveBeenCalled();
    intersect(true); await waitFor(() => expect(getVis).toHaveBeenCalledTimes(1));
    intersect(false); fireEvent.focus(window); expect(getVis).toHaveBeenCalledTimes(1);

    reset();
    mockFetch({ [`GET /api/generate/${kUsed}`]: () => json({ key: { status: "job", job: jobOf({ approvalKey: kUsed, status: "success" }) } }) });
    render(<Part part={{ kind: "estimate", callId: "u", estimate: estimateOf({ approvalKey: kUsed, aspect: "16:9", width: 2048, height: 1152, frame: { id: FRAME, name: "Shot", width: 1920, height: 1080, crop: false, smaller: false } }), frameRequest: REQ }} live />);
    expect(runOf()!.getAttribute("aria-label")).toMatch(/16:9.*Shot/);
    fireEvent.focus(window);
    await waitFor(() => expect(runOf()).toBeNull());
  });
});

describe("key record invariants, Run all control, and frame busy marks", () => {
  it("reconciles lost start, lost poll, remounted unreadable card, older unused answer, and read timeout", async () => {
    let lost = false, up = false;
    const s = server({ net: { post: () => (lost = true), key: () => lost && !up } });
    render(<TurnView turn={turn(1)} />);
    await waitFor(() => expect(runOf()?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(runOf()!);
    await waitFor(() => expect(statusOf()).toBe(NOT_CONFIRMED));
    expect(runOf()).toBeNull();
    up = true;
    await waitFor(() => expect(statusOf()).toContain("Placed in the frame"), { timeout: 3000 });
    expect(s.starts()).toEqual([keyOf(0)]);

    // Lost poll -> LOST_POLL -> recovers
    reset(); let downPoll = true;
    server({ net: { job: () => downPoll } });
    render(<TurnView turn={turn(1)} />);
    await waitFor(() => expect(runOf()).not.toBeNull());
    fireEvent.click(runOf()!);
    await waitFor(() => expect(statusOf()).toBe(LOST_POLL), { timeout: 3000 });
    downPoll = false;
    await waitFor(() => expect(statusOf()).toContain("Placed in the frame"), { timeout: 3000 });

    // Remounted card while server down -> not confirmed -> job
    reset(); let ans: () => Response = () => json({ key: { status: "unused" } });
    mockFetch({ [`GET /api/generate/${KEY}`]: () => ans() });
    const first = render(<Part part={histPart} live={false} />);
    await waitFor(() => expect(runOf()?.textContent).toBe("Run · 2 credits"));
    first.unmount(); ans = down;
    render(<Part part={histPart} live={false} />);
    await waitFor(() => expect(statusOf()).toBe(NOT_CONFIRMED));
    ans = () => json({ key: { status: "job", job: doneJob } });
    await waitFor(() => expect(statusOf()).toMatch(/^Placed in the frame/), { timeout: 3000 });

    // Older 'unused' does not hide job; read timeout becomes unconfirmed
    reset();
    const reads: ((r: Response) => void)[] = []; let n = 0;
    mockFetch({ "GET /api/generate/options": (c) => json({ options: MOCK_OPTIONS, ...(c.url.includes("canvas=main") ? { open: [doneJob] } : {}) }), [`GET /api/generate/${KEY}`]: () => (n++ === 0 ? down() : new Promise<Response>((r) => reads.push(r))) });
    const off = watchKey(KEY); readKey(KEY);
    await waitFor(() => expect(keyState(KEY)?.state).toBe("unconfirmed"));
    await waitFor(() => expect(reads).toHaveLength(1));
    hydrateCanvas("main"); await waitFor(() => expect(keyState(KEY)?.state).toBe("job"));
    reads[0]!(json({ key: { status: "unused" } }));
    await new Promise((r) => setTimeout(r, 40));
    expect(keyState(KEY)?.state).toBe("job");
    off(); expect(keyState(KEY)?.state).toBe("job");

    reset(); keyTiming.readTimeoutMs = 40;
    mockFetch({ "POST /api/generate": OFFLINE, [`GET /api/generate/${KEY}`]: (c: Call) => new Promise<Response>((_, rej) => c.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")))) });
    const off2 = watchKey(KEY);
    expect((await startKey({ key: KEY, req: REQ, estimate: stored })).state).toBe("unconfirmed");
    off2();
  });

  it("labels a group of Codex shots as subscription runs without a credit total", async () => {
    server();
    render(<TurnView turn={turn(2, () => ({ provider: "codex", credits: 0, livePrice: false }))} />);
    expect((await screen.findByTestId("agent-run-all-button")).textContent).toBe("Run all");
    for (const card of screen.getAllByTestId("agent-estimate-card")) {
      expect(card.textContent).toContain("ChatGPT subscription");
      expect(card.textContent).not.toMatch(/credits|fixed price/i);
    }
  });

  it("Run all: caps concurrency at 4, supports Stop (during run, preflight cap read, & 429 retries), summarizes outcomes, checks cap, and reflects replacement jobs", async () => {
    // Hidden for 1 card or 1 runnable card
    server();
    const one = render(<TurnView turn={turn(1)} />);
    await waitFor(() => expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(1));
    expect(control()).toBeNull(); one.unmount();

    // Concurrency 4 + Stop -> open finish, remaining stay runnable
    reset(); let held = true;
    const s = server({ open: () => held });
    render(<TurnView turn={turn(6)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(s.starts()).toHaveLength(4));
    fireEvent.click(within(control()!).getByTestId("agent-run-all-stop"));
    await waitFor(() => expect(control()!.textContent).toContain("Stopping: open pictures finish"));
    act(() => void (held = false));
    await waitFor(() => expect(summary()).toBe("4 placed, 2 not started"), { timeout: 5000 });
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-button").textContent).toBe("Run all · 4 credits"));

    // Stop cancels pending preflight cap read (audit 14)
    reset(); let block = false, sig: AbortSignal | null = null;
    const gate = deferred<void>();
    const sPre = server({ preflight: (rq) => !block ? undefined : ((sig = rq), Promise.race([gate.promise, new Promise<void>((_, rej) => rq?.addEventListener("abort", () => rej(rq.reason), { once: true }))])) });
    render(<TurnView turn={turn(2)} />);
    const runAllBtn = await screen.findByTestId("agent-run-all-button");
    const reads = sPre.find("GET", "/api/generate/options").length;
    block = true; fireEvent.click(runAllBtn);
    try {
      await waitFor(() => expect(sPre.find("GET", "/api/generate/options")).toHaveLength(reads + 1));
      fireEvent.click(screen.getByTestId("agent-run-all-stop"));
      expect((sig as AbortSignal | null)?.aborted).toBe(true);
      block = false;
      fireEvent.click(await screen.findByTestId("agent-run-all-button"));
      await waitFor(() => expect(sPre.starts()).toHaveLength(2));
    } finally { gate.resolve(); }

    // Failure summary + cap refusal + 429 Stop
    reset();
    server({ end: (i) => (i === 1 ? { status: "failure", errorCode: "provider_error", landing: { placed: false, reason: "left" } } : {}) });
    render(<TurnView turn={turn(3)} />);
    fireEvent.click(await screen.findByTestId("agent-run-all-button"));
    await waitFor(() => expect(summary()).toBe("2 placed, 1 failed"), { timeout: 5000 });

    reset(); const sCap = server({ left: 3 });
    render(<TurnView turn={turn(3)} />);
    fireEvent.click(await screen.findByTestId("agent-run-all-button"));
    await waitFor(() => expect(control()!.textContent).toContain("3 pictures cost 6 credits; 3 are left today."));
    expect(sCap.starts()).toHaveLength(0);

    reset(); const s429 = server({ post: () => json({ error: "Four generating" }, 429) });
    render(<TurnView turn={turn(2)} />);
    fireEvent.click(await screen.findByTestId("agent-run-all-button"));
    await waitFor(() => expect(s429.starts().length).toBeGreaterThanOrEqual(4), { timeout: 3000 });
    fireEvent.click(screen.getByTestId("agent-run-all-stop"));
    await waitFor(() => expect(summary()).toBe("2 not started"), { timeout: 3000 });

    // Replacement job from another tab ("already started" -> "3 placed") & unconfirmed in Run all ("1 placed, 1 not confirmed" -> "2 placed")
    reset(); let lost2 = false, up2 = false;
    server({ net: { post: (i) => i === 0 && (lost2 = true), key: (i) => i === 0 && lost2 && !up2 } });
    render(<TurnView turn={turn(2)} />);
    fireEvent.click(await screen.findByTestId("agent-run-all-button"));
    await waitFor(() => expect(summary()).toBe("1 placed, 1 not confirmed"), { timeout: 3000 });
    up2 = true;
    await waitFor(() => expect(summary()).toBe("2 placed"), { timeout: 3000 });

    reset(); const THEIRS = hex("g_", 0xff); let bRan = false, open = true;
    const theirs = (): GenJob => jobOf({ id: THEIRS, frameId: frameOf(0), canvasId: "main", approvalKey: hex("a_", 0xff), credits: 2, ...(open ? { status: "in_progress" } : { status: "success", landing: { placed: true, reason: null } }) });
    const sRep = server({ status: (i) => (i === 0 && bRan ? { status: "job", job: theirs() } : undefined) });
    const base = sRep.fn.getMockImplementation()!;
    sRep.fn.mockImplementation((inp, init) => (String(inp).includes(THEIRS) ? Promise.resolve(json({ job: theirs() })) : base(inp, init)));
    render(<TurnView turn={turn(3)} />);
    await waitFor(() => expect(screen.getByTestId("agent-run-all-button").textContent).toBe("Run all · 6 credits"));
    bRan = true; fireEvent.click(screen.getByTestId("agent-run-all-button"));
    await waitFor(() => expect(summary()).toBe("2 placed, 1 already started"), { timeout: 3000 });
    open = false;
    await waitFor(() => expect(summary()).toBe("3 placed"), { timeout: 3000 });
  });

  it("shows frame busy mark from trackJob & canvas open-job hydration, and displays job's own model/size on card", async () => {
    const doc = createCanvasDoc(), id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, LOCAL), frame = getFrame(doc, id) as FrameNode;
    let done = false;
    const open = jobOf({ id: jobIdOf(0), frameId: id, canvasId: "main", status: "in_progress" });
    mockFetch({ "GET /api/generate/options": (c) => json({ options: MOCK_OPTIONS, ...(c.url.includes("canvas=main") ? { open: [open] } : {}) }), "GET /api/generate/*": () => json({ job: { ...open, ...(done ? { status: "success", landing: { placed: true, reason: null } } : {}) } }) });
    const before = JSON.stringify(doc.toJSON());
    render(<FrameLayer {...frameLayerProps(frame)} {...({ canvasId: "main" } as object)} />);
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-busy-${id}`)?.textContent).toBe("Generating"), { timeout: 3000 });
    done = true;
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-busy-${id}`)).toBeNull(), { timeout: 3000 });
    expect(JSON.stringify(doc.toJSON())).toBe(before);

    // trackJob directly & item 8 card truth
    reset(); let d2 = false;
    const job = jobOf({ id: jobIdOf(0), frameId: frameOf(0), canvasId: "main", status: "success", model: "mock-image-hq", resolution: "1k", quality: "high", aspect: "16:9", width: 1024, height: 576, credits: 4, landing: { placed: true, reason: null } });
    mockFetch({ "GET /api/generate/*": (c) => (c.url.includes("/a_") ? json({ key: { status: "job", job } }) : json({ job: { ...job, frameId: id, status: d2 ? "success" : "in_progress" } })) });
    render(<><FrameLayer {...frameLayerProps(frame)} /><TurnView turn={turn(1)} /></>);
    let p!: Promise<GenJob>;
    act(() => void (p = trackJob(jobOf({ id: jobIdOf(0), frameId: id, status: "in_progress" }), 20)));
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-busy-${id}`)?.textContent).toBe("Generating"));
    d2 = true; await act(async () => void (await p));
    expect(screen.queryByTestId(`maker-frame-busy-${id}`)).toBeNull();
    expect(within(cardAt()).getByTestId("agent-estimate-choice").textContent).toBe("mock · Mock image HQ · 1K · high · 16:9 · 1024 × 576 px");
    expect(cardAt().textContent).toContain("Estimate · 4 credits");
  });
});

it("tracks a live angle job by key without offering Run or resubmitting on reload", async () => {
  const completed = { ...doneJob, provider: "codex" as const, credits: 0, mode: "remix" as const, frameId: null };
  const f = mockFetch({
    [`GET /api/generate/${KEY}`]: () => json({ key: { status: "job", job: { ...completed, status: "in_progress", landing: undefined } } }),
    [`GET /api/generate/${completed.id}`]: () => json({ job: completed }),
  });
  const part = applyEvent(turn(0), {
    type: "estimate", callId: "angle", started: true,
    estimate: estimateOf({ provider: "codex", credits: 0, approvalKey: KEY }),
    request: { mode: "remix", prompt: "Show me this from another angle", canvas: { canvasId: "main" }, sources: [{ itemId: "u_source", part: null }] },
  }).parts[0]!;
  for (const live of [true, false]) {
    const view = render(<Part part={part} live={live} />);
    expect(runOf()).toBeNull();
    await waitFor(() => expect(statusOf()).toMatch(/Placed on the canvas/));
    expect(runOf()).toBeNull();
    view.unmount();
  }
  expect(f.find("POST", "/api/generate")).toHaveLength(0);
});
