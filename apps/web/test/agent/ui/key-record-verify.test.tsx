/**
 * W1-B2 after the verify of 01fce90f: the page's key record is narrowed by two rules.
 * - A job is final for a key: no later answer (an older read, a refusal) puts the key back to unused or expired.
 * - Only a job or a start survives the last card that watched the key: a card that mounts again asks the server.
 * (1) a remounted card whose read fails is not runnable; (2) a refused re-price with an unreadable key is not expired;
 * (3) an older "unused" answer does not hide a job; (4) a status read that never answers does not leave "Starting".
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { GenJob } from "@stash/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part } from "@/agent-ui/ChatPanel";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { hydrateCanvas, keyState, keyTiming, readKey, startKey, watchKey } from "@/agent-ui/key-state";
import { __resetRunAll } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import { estimateOf, jobOf, json, mockFetch, MOCK_OPTIONS, type Call } from "./helpers";

const FRAME = "0193a5b2-0000-7000-8000-000000000001";
const KEY = "a_" + "d".repeat(32);
const REQ = { mode: "generate" as const, prompt: "a desert road", sources: [], canvas: { canvasId: "main", frameId: FRAME }, model: "mock-image-1", resolution: "2k" };
const NOT_CONFIRMED = "Not confirmed. It may have started. Checking…";
const EXPIRED = "This estimate expired. Ask for a new one in the chat.";
const stored = estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, width: 2048, height: 1152, approvalKey: KEY, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false, name: "Shot 1" } });
const part = { kind: "estimate" as const, callId: "c1", estimate: stored, frameRequest: REQ };
const done: GenJob = jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null } });
const down = () => json({ error: "down" }, 503);
const card = () => screen.getByTestId("agent-estimate-card");
const status = () => within(card()).queryByTestId("agent-estimate-status")?.textContent;
const run = () => within(card()).queryByTestId("agent-estimate-run");
const until = (pred: () => boolean) => waitFor(() => expect(pred()).toBe(true), { timeout: 3000 });

beforeEach(() => {
  __resetAgentStores();
  __resetRunAll();
  Object.assign(keyTiming, { pollMs: 20, backoffMs: 20, maxBackoffMs: 40, retryMs: 20 });
  resetGenOptionsCache();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the key record after the verify", () => {
  it("(1) a card that mounts again while its key cannot be read offers no Run, then shows the job another tab started", async () => {
    let answer: () => Response = () => json({ key: { status: "unused" } });
    mockFetch({ [`GET /api/generate/${KEY}`]: () => answer() });
    const first = render(<Part part={part} live={false} />);
    await waitFor(() => expect(run()?.textContent).toBe("Run · 2 credits"));
    first.unmount(); // the dock folds; another tab runs the key; the server stops answering
    answer = down;
    render(<Part part={part} live={false} />);
    await waitFor(() => expect(status()).toBe(NOT_CONFIRMED));
    expect(run()).toBeNull();
    answer = () => json({ key: { status: "job", job: done } });
    await waitFor(() => expect(status()).toMatch(/^Placed in the frame/), { timeout: 3000 });
    expect(run()).toBeNull();
  });

  it("(2) a refused re-price whose key cannot be read is not confirmed, not expired, then shows the job", async () => {
    let up = false;
    mockFetch({
      "POST /api/generate/estimate": () => json({ error: "This estimate was already priced again in another place." }, 409),
      [`GET /api/generate/${KEY}`]: () => (up ? json({ key: { status: "job", job: done } }) : down()),
    });
    render(<Part part={part} live />);
    await within(card()).findByTestId("gen-level");
    fireEvent.change(within(card()).getByTestId("gen-level"), { target: { value: "0" } });
    await waitFor(() => expect(status()).toBe(NOT_CONFIRMED), { timeout: 3000 });
    expect(status()).not.toBe(EXPIRED);
    expect(run()).toBeNull();
    up = true;
    await waitFor(() => expect(status()).toMatch(/^Placed in the frame/), { timeout: 3000 });
  });

  it("(3) an older 'unused' answer that arrives after the page learned the key's job does not hide the job", async () => {
    const reads: ((r: Response) => void)[] = [];
    let n = 0;
    mockFetch({
      "GET /api/generate/options": (c) => json({ options: MOCK_OPTIONS, ...(c.url.includes("canvas=main") ? { open: [done] } : {}) }),
      // The first read fails; the second (the reconcile) is held until the test answers it.
      [`GET /api/generate/${KEY}`]: () => (n++ === 0 ? down() : new Promise<Response>((r) => reads.push(r))),
    });
    const off = watchKey(KEY);
    readKey(KEY);
    await until(() => keyState(KEY)?.state === "unconfirmed");
    await until(() => reads.length === 1);
    hydrateCanvas("main");
    await until(() => keyState(KEY)?.state === "job");
    reads[0]!(json({ key: { status: "unused" } }));
    await new Promise((r) => setTimeout(r, 80));
    expect(keyState(KEY)?.state).toBe("job");
    off();
    expect(keyState(KEY)?.state).toBe("job"); // a job survives its last watcher
  });

  it("(4) a start whose answer is lost and whose status read never answers becomes not confirmed, not 'Starting' for ever", async () => {
    Object.assign(keyTiming, { readTimeoutMs: 40 });
    const never = (c: Call) => new Promise<Response>((_, rej) => c.signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError"))));
    mockFetch({ "POST /api/generate": () => Promise.reject(new TypeError("fetch failed")), [`GET /api/generate/${KEY}`]: never });
    const off = watchKey(KEY);
    const s = await startKey({ key: KEY, req: REQ, estimate: stored });
    expect(s.state).toBe("unconfirmed");
    off();
  });
});
