/**
 * W1-B2 R7: the chat's Run all control (label and N, hidden under two runnable cards, Stop, the summary, the cap), the
 * canvas busy mark of a frame with an open job, and the card that shows its job's own model and size (item 8).
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createCanvasDoc, createFrame, getFrame, LOCAL } from "@stash/doc";
import type { FrameNode, GenEstimate, GenJob, GenKeyStatus } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { __resetRunAll, trackJob } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import type { AssistantTurn } from "@/agent-ui/thread";
import { FrameLayer } from "@/maker-canvas/FrameLayer";
import { estimateOf, jobOf, json, mockFetch, MOCK_OPTIONS } from "./helpers";

beforeEach(() => {
  __resetAgentStores();
  __resetRunAll();
  resetGenOptionsCache();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const hex = (p: string, i: number) => p + i.toString(16).padStart(32, "0");
const keyOf = (i: number) => hex("a_", i + 1);
const jobIdOf = (i: number) => hex("g_", i + 1);
const frameOf = (i: number) => `0193a5b2-0000-7000-8000-${String(i + 1).padStart(12, "0")}`;
const indexOf = (id: string) => parseInt(id.slice(2), 16) - 1;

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

/** A fake server: key status per card, a job per start, jobs held open until `release()`. */
function server(o: { left?: number; status?: (i: number) => GenKeyStatus; end?: (i: number) => Partial<GenJob>; hold?: boolean; preflight?: (signal: AbortSignal | null | undefined) => Promise<void> | undefined } = {}) {
  const started = new Set<number>();
  let held = o.hold ?? false;
  const job = (i: number): GenJob =>
    jobOf({ id: jobIdOf(i), frameId: frameOf(i), canvasId: "main", approvalKey: keyOf(i), credits: 2, ...(held ? { status: "in_progress" } : { status: "success", landing: { placed: true, reason: null }, ...o.end?.(i) }) });
  const f = mockFetch({
    "GET /api/generate/options": async (c) => {
      await o.preflight?.(c.signal);
      return json({ options: MOCK_OPTIONS, cap: { spentToday: 4, dailyCap: 4 + (o.left ?? 100) } });
    },
    "POST /api/generate": (c) => {
      const i = indexOf((c.body as { approved: { key: string } }).approved.key);
      started.add(i);
      return json({ job: { ...job(i), status: "initiated", landing: undefined } }, 202);
    },
    "GET /api/generate/*": (c) => {
      const id = c.url.split("/").pop()!.split("?")[0]!;
      const i = indexOf(id);
      if (id.startsWith("g_")) return json({ job: job(i) });
      if (started.has(i)) return json({ key: { status: "job", job: job(i) } });
      return json({ key: o.status?.(i) ?? { status: "unused" } });
    },
  });
  return { ...f, starts: () => f.find("POST", "/api/generate"), release: () => (held = false) };
}

const control = () => screen.queryByTestId("agent-run-all");

describe("Run all control", () => {
  it("audit 14: Stop cancels a pending cap read and lets all cards run again", async () => {
    let block = false;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let signal: AbortSignal | null | undefined;
    const s = server({ preflight: (requestSignal) => {
      if (!block) return;
      signal = requestSignal;
      return Promise.race([pending, new Promise<void>((_, reject) => {
        requestSignal?.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
      })]);
    } });
    render(<TurnView turn={turn(2)} />);
    const run = await screen.findByTestId("agent-run-all-button");
    const reads = s.find("GET", "/api/generate/options").length;
    block = true;
    fireEvent.click(run);
    try {
      await waitFor(() => expect(s.find("GET", "/api/generate/options")).toHaveLength(reads + 1));
      fireEvent.click(screen.getByTestId("agent-run-all-stop"));
      expect(signal?.aborted).toBe(true);
      await screen.findByTestId("agent-run-all-button");
      expect(s.starts()).toHaveLength(0);
      block = false;
      fireEvent.click(screen.getByTestId("agent-run-all-button"));
      await waitFor(() => expect(s.starts()).toHaveLength(2));
    } finally {
      release();
    }
  });

  it("shows Run all with the sum of the runnable cards and their count; every card keeps its own Run", async () => {
    server();
    render(<TurnView turn={turn(3)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    expect(within(control()!).getByTestId("agent-run-all-button").textContent).toBe("Run all · 6 credits");
    expect(control()!.textContent).toContain("3 pictures");
    expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(3);
  });

  it("is hidden with one card, and when only one card of the turn can still run", async () => {
    server();
    const { unmount } = render(<TurnView turn={turn(1)} />);
    await waitFor(() => expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(1));
    expect(control()).toBeNull();
    unmount();
    server({ status: (i) => (i === 0 ? { status: "job", job: jobOf({ id: jobIdOf(0), status: "success", frameId: frameOf(0) }) } : i === 1 ? { status: "replaced" } : { status: "unused" }) });
    render(<TurnView turn={turn(3)} />);
    await waitFor(() => expect(screen.getAllByTestId("agent-estimate-run")).toHaveLength(1));
    expect(control()).toBeNull();
  });

  it("starts each card with its own key, at most four at a time; Stop starts no more, open jobs finish, and the rest can run again", async () => {
    const s = server({ hold: true });
    render(<TurnView turn={turn(6)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(s.starts()).toHaveLength(4));
    await new Promise((r) => setTimeout(r, 100));
    expect(s.starts()).toHaveLength(4);
    expect(new Set(s.starts().map((c) => (c.body as { approved: { key: string } }).approved.key))).toEqual(new Set([0, 1, 2, 3].map(keyOf)));
    fireEvent.click(within(control()!).getByTestId("agent-run-all-stop"));
    await waitFor(() => expect(control()!.textContent).toContain("Stopping: open pictures finish"));
    act(() => void s.release());
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-summary").textContent).toBe("4 placed, 2 not started"), { timeout: 5000 });
    expect(s.starts()).toHaveLength(4);
    // The two that did not start are still ready: the control offers them again with the new N.
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-button").textContent).toBe("Run all · 4 credits"));
    expect(control()!.textContent).toContain("2 pictures");
  });

  it("says the result in one line when the set has settled; a failed card shows its failure", async () => {
    server({ end: (i) => (i === 1 ? { status: "failure", errorCode: "provider_error", landing: { placed: false, reason: "the frame was left as it was" } } : {}) });
    render(<TurnView turn={turn(3)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(within(control()!).getByTestId("agent-run-all-summary").textContent).toBe("2 placed, 1 failed"), { timeout: 5000 });
    const cards = screen.getAllByTestId("agent-estimate-card");
    await waitFor(() => expect(within(cards[0]!).getByTestId("agent-estimate-status").textContent).toContain("Placed in the frame"));
    await waitFor(() => expect(within(cards[1]!).queryByTestId("agent-estimate-run")).toBeNull());
  });

  it("over what is left of the daily cap (read at the click) starts none and says why", async () => {
    const s = server({ left: 3 });
    render(<TurnView turn={turn(3)} />);
    await waitFor(() => expect(control()).not.toBeNull());
    fireEvent.click(within(control()!).getByTestId("agent-run-all-button"));
    await waitFor(() => expect(control()!.textContent).toContain("3 pictures cost 6 credits; 3 are left today."));
    expect(s.starts()).toHaveLength(0);
    expect(s.find("GET", "/api/generate/options").length).toBeGreaterThan(0);
  });
});

describe("frame busy mark", () => {
  it("shows on the frame while its job is open and clears when the job ends (no doc write)", async () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "storyboard", presetId: "sb-wide", x: 0, y: 0, name: "Shot 1" }, LOCAL);
    const frame = getFrame(doc, id) as FrameNode;
    let done = false;
    mockFetch({ "GET /api/generate/*": () => json({ job: jobOf({ id: jobIdOf(0), frameId: id, status: done ? "success" : "in_progress" }) }) });
    const noop = () => undefined;
    render(
      <FrameLayer frames={[frame]} childrenOf={new Map()} selected={new Set()} zoom={0.5} view={{ left: -1e6, top: -1e6, right: 1e6, bottom: 1e6 }} editingId={null} dropTargetId={null} guides={[]} onNodeDown={noop} onResizeDown={noop} onEditText={noop} onCommitText={noop} onCancelEdit={noop} />,
    );
    expect(screen.queryByTestId(`maker-frame-busy-${id}`)).toBeNull();
    const before = JSON.stringify(doc.toJSON());
    let final: Promise<GenJob> | undefined;
    act(() => void (final = trackJob(jobOf({ id: jobIdOf(0), frameId: id, status: "in_progress" }), 20)));
    await waitFor(() => expect(screen.queryByTestId(`maker-frame-busy-${id}`)?.textContent).toBe("Generating"));
    done = true;
    await act(async () => void (await final));
    expect(screen.queryByTestId(`maker-frame-busy-${id}`)).toBeNull();
    expect(JSON.stringify(doc.toJSON())).toBe(before);
  });
});

describe("card truth after a re-price (item 8)", () => {
  it("a card whose key made a job shows the job's own model, level and size", async () => {
    const job = jobOf({ id: jobIdOf(0), frameId: frameOf(0), canvasId: "main", status: "success", model: "mock-image-hq", resolution: "1k", quality: "high", aspect: "16:9", width: 1024, height: 576, credits: 4, landing: { placed: true, reason: null } });
    mockFetch({ "GET /api/generate/*": (c) => (c.url.includes("/a_") ? json({ key: { status: "job", job } }) : json({ job })) });
    render(<TurnView turn={turn(1)} />);
    const card = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(within(card).getByTestId("agent-estimate-status").textContent).toContain("Placed in the frame"));
    expect(within(card).getByTestId("agent-estimate-choice").textContent).toBe("mock · Mock image HQ · 1K · high · 16:9 · 1024 × 576 px");
    expect(card.textContent).toContain("Estimate · 4 credits");
  });
});
