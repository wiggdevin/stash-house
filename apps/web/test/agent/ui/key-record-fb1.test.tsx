/**
 * W1-B2 fix batch 1: one page record of approval-key state, shared by the cards, Run all and the frame marks.
 * (a, b) BLOCK 1: a start whose answer and status read were lost is "not confirmed", never failed or runnable, and the
 * page reconciles it by key. (c) a lost poll is "not confirmed", not "Generating" forever. (d) BLOCK 2: a card whose key
 * another tab priced again and ran shows that job, and the summary says "already started". (e) a key that changes after
 * the card mounted updates the card and Run all. (f) Stop under 429. (g) a canvas load shows the marks of its open jobs.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import type { FrameNode, GenEstimate, GenJob, GenKeyStatus } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import * as RunAll from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import type { AssistantTurn } from "@/agent-ui/thread";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { estimateOf, jobOf, json, mockFetch, MOCK_OPTIONS } from "./helpers";

beforeEach(() => {
  __resetAgentStores();
  RunAll.__resetRunAll();
  // Fast polls and backoff (the knob is new in fix batch 1; before it the defaults run).
  const timing = (RunAll as { keyTiming?: Record<string, number> }).keyTiming;
  if (timing) Object.assign(timing, { pollMs: 20, backoffMs: 20, maxBackoffMs: 40, retryMs: 20 });
  resetGenOptionsCache();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const NOT_CONFIRMED = "Not confirmed. It may have started. Checking…";
const LOST_POLL = "Not confirmed. It may still be generating. Checking…";
const EXPIRED = "This estimate expired. Ask for a new one in the chat.";
const hex = (p: string, i: number) => p + i.toString(16).padStart(32, "0");
const keyOf = (i: number) => hex("a_", i + 1);
const jobIdOf = (i: number) => hex("g_", i + 1);
const frameOf = (i: number) => `0193a5b2-0000-7000-8000-${String(i + 1).padStart(12, "0")}`;
const indexOf = (id: string) => parseInt(id.slice(2), 16) - 1;
const OFFLINE = () => Promise.reject(new TypeError("fetch failed"));

function turn(n: number, over: (i: number) => Partial<GenEstimate> = () => ({})): AssistantTurn {
  return {
    id: "t1",
    role: "assistant",
    status: "done",
    model: null,
    provider: null,
    inspiration: null,
    error: null,
    parts: Array.from({ length: n }, (_, i) => ({
      kind: "estimate" as const,
      callId: `c${i}`,
      estimate: estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, width: 2048, height: 1152, approvalKey: keyOf(i), frame: { id: frameOf(i), width: 1920, height: 1080, crop: false, smaller: false }, ...over(i) }),
      frameRequest: { mode: "generate" as const, prompt: `shot ${i + 1}`, sources: [], canvas: { canvasId: "main", frameId: frameOf(i) }, model: "mock-image-1", resolution: "2k" },
    })),
  };
}

/**
 * A fake server. Each accepted start makes one job (`made`). `net` decides, per call, whether the answer is lost:
 * `post(i)` loses the start's answer after the job is made, `key(i)` and `job(i)` lose a status read or a poll.
 */
function server(o: {
  left?: number;
  status?: (i: number) => GenKeyStatus | undefined;
  open?: () => boolean;
  post?: (i: number) => Response | undefined;
  net?: { post?: (i: number) => boolean; key?: (i: number) => boolean; job?: (i: number) => boolean };
}) {
  const made = new Set<number>();
  const job = (i: number): GenJob =>
    jobOf({ id: jobIdOf(i), frameId: frameOf(i), canvasId: "main", approvalKey: keyOf(i), credits: 2, ...(o.open?.() ? { status: "in_progress" } : { status: "success", landing: { placed: true, reason: null } }) });
  const f = mockFetch({
    "GET /api/generate/options": () => json({ options: MOCK_OPTIONS, cap: { spentToday: 4, dailyCap: 4 + (o.left ?? 100) } }),
    "POST /api/generate": (c) => {
      const i = indexOf((c.body as { approved: { key: string } }).approved.key);
      const refused = o.post?.(i);
      if (refused) return refused;
      made.add(i);
      if (o.net?.post?.(i)) return OFFLINE();
      return json({ job: { ...job(i), status: "initiated", landing: undefined } }, 202);
    },
    "GET /api/generate/*": (c) => {
      const id = c.url.split("/").pop()!.split("?")[0]!;
      const i = indexOf(id);
      if (id.startsWith("g_")) return o.net?.job?.(i) ? OFFLINE() : json({ job: job(i) });
      if (o.net?.key?.(i)) return OFFLINE();
      if (made.has(i)) return json({ key: { status: "job", job: job(i) } });
      return json({ key: o.status?.(i) ?? { status: "unused" } });
    },
  });
  return { ...f, made, starts: () => f.find("POST", "/api/generate").map((c) => (c.body as { approved: { key: string } }).approved.key) };
}

const control = () => screen.queryByTestId("agent-run-all");
const summary = () => screen.queryByTestId("agent-run-all-summary")?.textContent;
const cardAt = (i: number) => screen.getAllByTestId("agent-estimate-card")[i]!;
const statusOf = (i: number) => within(cardAt(i)).queryByTestId("agent-estimate-status")?.textContent ?? "";
const runOf = (i: number) => within(cardAt(i)).queryByTestId("agent-estimate-run");
const pause = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe("BLOCK 1: a start not confirmed is never failed and never runnable as if nothing happened", () => {
  it("(a) card: lost start and lost status read say 'not confirmed', offer no Run, then reconcile by key to the job", async () => {
    let lost = false;
    let up = false;
    const s = server({ net: { post: () => (lost = true), key: () => lost && !up } });
    render(<TurnView turn={turn(1)} />);
    await waitFor(() => expect(runOf(0)?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(runOf(0)!);
    await waitFor(() => expect(statusOf(0)).toBe(NOT_CONFIRMED));
    expect(runOf(0)).toBeNull();
    await pause(120);
    expect(statusOf(0)).toBe(NOT_CONFIRMED);
    expect(runOf(0)).toBeNull();
    up = true;
    await waitFor(() => expect(statusOf(0)).toContain("Placed in the frame"), { timeout: 3000 });
    expect(runOf(0)).toBeNull();
    expect(s.starts()).toEqual([keyOf(0)]);
    expect(s.made.size).toBe(1);
  });

  it("(b) Run all: the summary counts the unknown one apart ('1 not confirmed'), then the real result once known", async () => {
    let lost = false;
    let up = false;
    const s = server({ net: { post: (i) => i === 0 && (lost = true), key: (i) => i === 0 && lost && !up } });
    render(<TurnView turn={turn(2)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(summary()).toBe("1 placed, 1 not confirmed"), { timeout: 3000 });
    expect(statusOf(0)).toBe(NOT_CONFIRMED);
    expect(runOf(0)).toBeNull();
    up = true;
    await waitFor(() => expect(summary()).toBe("2 placed"), { timeout: 3000 });
    expect(s.starts().sort()).toEqual([keyOf(0), keyOf(1)]);
    expect(s.made.size).toBe(2);
  });

  it("(c) a poll that loses the network says 'not confirmed', not 'Generating' forever, and keeps reconciling", async () => {
    let down = true;
    const s = server({ net: { job: () => down } });
    render(<TurnView turn={turn(1)} />);
    await waitFor(() => expect(runOf(0)?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(runOf(0)!);
    await waitFor(() => expect(statusOf(0)).toBe(LOST_POLL), { timeout: 3000 });
    expect(runOf(0)).toBeNull();
    down = false;
    await waitFor(() => expect(statusOf(0)).toContain("Placed in the frame"), { timeout: 3000 });
    expect(s.starts()).toEqual([keyOf(0)]);
  });
});

describe("BLOCK 2: the job a replacement key started shows on the card that was asked about", () => {
  it("(d) tab B priced card 1 again and ran it: tab A's card shows that job with no Run; the summary says 'already started'", async () => {
    const THEIRS = hex("g_", 0xff);
    let bRan = false;
    let open = true;
    const theirs = (): GenJob =>
      jobOf({ id: THEIRS, frameId: frameOf(0), canvasId: "main", approvalKey: hex("a_", 0xff), credits: 2, ...(open ? { status: "in_progress" } : { status: "success", landing: { placed: true, reason: null } }) });
    const s = server({ status: (i) => (i === 0 && bRan ? { status: "job", job: theirs() } : undefined) });
    // Their job's polls are answered too.
    const base = s.fn.getMockImplementation()!;
    s.fn.mockImplementation((input, init) => (String(input).includes(THEIRS) ? Promise.resolve(json({ job: theirs() })) : base(input, init)));
    render(<TurnView turn={turn(3)} />);
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-button").textContent).toBe("Run all · 6 credits"));
    bRan = true;
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(summary()).toBe("2 placed, 1 already started"), { timeout: 3000 });
    expect(runOf(0)).toBeNull();
    expect(statusOf(0)).not.toBe("");
    expect(statusOf(0)).not.toContain("Placed");
    open = false;
    await waitFor(() => expect(summary()).toBe("3 placed"), { timeout: 3000 });
    await waitFor(() => expect(statusOf(0)).toContain("Placed in the frame"));
    expect(runOf(0)).toBeNull();
    expect(s.starts().sort()).toEqual([keyOf(1), keyOf(2)]);
  });
});

describe("WARN 3: a key that changes after the card mounted updates the card and Run all", () => {
  it("(e) learned at a refused click: the replaced card expires, the one with a job shows it; neither runs or counts", async () => {
    let left = 3;
    let changed = false;
    const done = jobOf({ id: hex("g_", 0xee), frameId: frameOf(3), canvasId: "main", approvalKey: keyOf(3), credits: 2, status: "success", landing: { placed: true, reason: null } });
    const s = server({
      get left() {
        return left;
      },
      status: (i) => (!changed ? undefined : i === 1 ? { status: "replaced" } : i === 3 ? { status: "job", job: done } : undefined),
    } as Parameters<typeof server>[0]);
    const base = s.fn.getMockImplementation()!;
    s.fn.mockImplementation((input, init) => (String(input).includes(done.id) ? Promise.resolve(json({ job: done })) : base(input, init)));
    render(<TurnView turn={turn(4)} />);
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-button").textContent).toBe("Run all · 8 credits"));
    expect(runOf(1)).not.toBeNull();
    expect(runOf(3)).not.toBeNull();
    changed = true;
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(control()!.textContent).toContain("2 pictures cost 4 credits; 3 are left today."));
    await waitFor(() => expect(statusOf(1)).toBe(EXPIRED));
    await waitFor(() => expect(statusOf(3)).toContain("Placed in the frame"));
    expect(runOf(1)).toBeNull();
    expect(runOf(3)).toBeNull();
    left = 100;
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-button").textContent).toBe("Run all · 4 credits"));
    expect(control()!.textContent).toContain("2 pictures");
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(summary()).toBe("2 placed"), { timeout: 3000 });
    expect(s.starts().sort()).toEqual([keyOf(0), keyOf(2)]);
  });
});

describe("WARN 4: Stop under 429", () => {
  it("(f) four foreign jobs hold the server's slots: Stop shows while the starts wait, and Stop ends the retries", async () => {
    const s = server({ post: () => json({ error: "Four pictures are already generating. Wait for one to finish." }, 429) });
    render(<TurnView turn={turn(2)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(s.starts().length).toBeGreaterThanOrEqual(4), { timeout: 3000 });
    await waitFor(() => expect(control()!.textContent).toContain("2 waiting"));
    expect(screen.queryByTestId("agent-run-all-stop")).not.toBeNull();
    fireEvent.click(screen.getByTestId("agent-run-all-stop"));
    await waitFor(() => expect(summary()).toBe("2 not started"), { timeout: 3000 });
    const posted = s.starts().length;
    await pause(150);
    expect(s.starts().length).toBe(posted);
    expect(s.made.size).toBe(0);
  });
});

describe("WARN 5: a canvas load shows the marks of its open frame jobs", () => {
  it("(g) reload with the chat folded: the open job of a frame shows its mark with no card, and it clears when the job ends", async () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, LOCAL);
    const frame = getFrame(doc, id) as FrameNode;
    let done = false;
    const open = jobOf({ id: jobIdOf(0), frameId: id, canvasId: "main", status: "in_progress" });
    const f = mockFetch({
      "GET /api/generate/options": (c) => json({ options: MOCK_OPTIONS, ...(c.url.includes("canvas=main") ? { open: [open] } : {}) }),
      "GET /api/generate/*": () => json({ job: { ...open, ...(done ? { status: "success", landing: { placed: true, reason: null } } : {}) } }),
    });
    const noop = () => undefined;
    const props = { frames: [frame], childrenOf: new Map(), selected: new Set<string>(), zoom: 0.5, view: { left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }, editingId: null, dropTargetId: null, guides: [], onNodeDown: noop, onResizeDown: noop, onEditText: noop, onCommitText: noop, onCancelEdit: noop };
    render(<FrameLayer {...props} {...({ canvasId: "main" } as object)} />);
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-busy-${id}`)?.textContent).toBe("Generating"), { timeout: 3000 });
    expect(f.calls.some((c) => c.url.includes("/api/generate/options?canvas=main"))).toBe(true);
    done = true;
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-busy-${id}`)).toBeNull(), { timeout: 3000 });
  });
});
