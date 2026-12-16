/**
 * W1-B1 B7: the chat's estimate card for a picture that lands in a frame shows the model, level, aspect, pixel size and
 * price, and says in words when no setting reaches the frame (crop, or smaller than the frame) before any spend.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Part } from "@/agent-ui/ChatPanel";
import { resetGenOptionsCache } from "@/agent-ui/genOptions";
import { keyTiming } from "@/agent-ui/key-state";
import { __resetRunAll } from "@/agent-ui/run-all";
import { __resetAgentStores } from "@/agent-ui/store";
import type { GenEstimate } from "@stash/schema";
import { estimateOf, jobOf, json, mockFetch } from "./helpers";

const FRAME = "0193a5b2-0000-7000-8000-000000000001";
const REQ = { mode: "generate" as const, prompt: "a desert road", sources: [], canvas: { canvasId: "main", frameId: FRAME }, model: "mock-image-1", resolution: "2k" };

beforeEach(() => {
  __resetAgentStores();
  // The page's key record (key-state.ts) is page state: each test is a new page.
  __resetRunAll();
  resetGenOptionsCache();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const card = async (over: Partial<GenEstimate>) => {
  mockFetch({});
  render(<Part part={{ kind: "estimate", callId: "c1", estimate: estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, ...over }), request: REQ }} live />);
  const el = screen.getByTestId("agent-estimate-card");
  await within(el).findByTestId("gen-level"); // the options table has loaded
  return el;
};

describe("estimate card for a frame", () => {
  it("shows model, level, aspect, pixel size and price, and that it fits the frame", async () => {
    const el = await card({ width: 2048, height: 1152, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false } });
    expect(within(el).getByTestId("agent-estimate-choice").textContent).toBe("mock · Mock image · 2K · 16:9 · 2048 × 1152 px");
    expect(el.textContent).toContain("Estimate · 2 credits");
    expect(within(el).getByTestId("agent-estimate-run").textContent).toBe("Run · 2 credits");
    expect(within(el).getByTestId("agent-estimate-frame").textContent).toBe("Lands in the frame (1920 × 1080).");
  });

  it("says when the picture will be cropped to the frame", async () => {
    const el = await card({ aspect: "4:5", width: 1638, height: 2048, frame: { id: FRAME, width: 1000, height: 1400, crop: true, smaller: false } });
    expect(within(el).getByTestId("agent-estimate-frame").textContent).toBe("Lands in the frame (1000 × 1400), cropped: the picture is 4:5 and the frame is not.");
  });

  it("says when the picture is smaller than the frame", async () => {
    const el = await card({ resolution: "4k", width: 4096, height: 2304, frame: { id: FRAME, width: 7680, height: 4320, crop: false, smaller: true } });
    expect(within(el).getByTestId("agent-estimate-frame").textContent).toBe("Lands in the frame (7680 × 4320), smaller than the frame.");
  });

  it("shows no frame line for a picture with no frame", async () => {
    const el = await card({ width: 2048, height: 1152 });
    expect(within(el).queryByTestId("agent-estimate-frame")).toBeNull();
    expect(within(el).getByTestId("agent-estimate-choice").textContent).toBe("mock · Mock image · 2K · 16:9 · 2048 × 1152 px");
  });

  it("runs a frame card from its frameRequest with its frame and key, and says once that it was made but not placed", async () => {
    const key = "a_" + "c".repeat(32);
    const estimate = estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, width: 2048, height: 1152, approvalKey: key, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false } });
    const reason = `made, not placed: frame ${FRAME} is not on this canvas`;
    const f = mockFetch({
      "POST /api/generate": () => json({ job: jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", landing: { placed: false, reason } }) }),
    });
    render(<Part part={{ kind: "estimate", callId: "c1", estimate, frameRequest: REQ }} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(within(el).queryByTestId("agent-estimate-run")?.textContent).toBe("Run · 2 credits"));
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ canvas: { canvasId: "main", frameId: FRAME }, approved: { key, credits: 2, aspect: "16:9" } });
    await waitFor(() => expect(within(el).getByTestId("agent-estimate-status").textContent).toBe(`Made, not placed: frame ${FRAME} is not on this canvas. It is in the library.`), { timeout: 4000 });
  });

  it("names the frame it lands in, and says 'about' for a provider that may return another size", async () => {
    const el = await card({ provider: "higgsfield", width: 2048, height: 1152, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false, name: "Shot 2" } });
    expect(within(el).getByTestId("agent-estimate-frame").textContent).toBe("Lands in Shot 2 (1920 × 1080).");
    expect(within(el).getByTestId("agent-estimate-choice").textContent).toContain("about 2048 × 1152 px");
  });
});

/**
 * Fix batch 1, B-05 (narrowed after the verify of 74eadfc1): a card from history asks what its key did before it offers
 * anything, and offers Run only for an unused key; any other key, or no key, leaves it expired with nothing to press. A card stored before this
 * batch also carries the legacy `request`; it is passed here too, so the build before the fix renders its Run.
 */
describe("estimate card from history", () => {
  const KEY = "a_" + "d".repeat(32);
  const K1 = "a_" + "1".repeat(32);
  const EXPIRED = "This estimate expired. Ask for a new one in the chat.";
  const stored = estimateOf({ model: "mock-image-1", resolution: "2k", aspect: "16:9", credits: 2, width: 2048, height: 1152, approvalKey: KEY, frame: { id: FRAME, width: 1920, height: 1080, crop: false, smaller: false, name: "Shot 1" } });
  const part = { kind: "estimate" as const, callId: "c1", estimate: stored, request: REQ, frameRequest: REQ };
  const history = () => render(<Part part={part} live={false} />);
  const status = (el: HTMLElement) => within(el).queryByTestId("agent-estimate-status")?.textContent;
  const button = (el: HTMLElement, id: string) => within(el).queryByTestId(id)?.textContent;
  const replacesOf = (call: { body: unknown } | undefined) => (call?.body as { replaces?: string } | null)?.replaces;
  /** What a card offers to press or change: Run or Check price, New estimate, the level and model controls. */
  const offered = (el: HTMLElement) => ["agent-estimate-run", "agent-estimate-new", "gen-level"].filter((id) => within(el).queryByTestId(id));
  const posts = (f: ReturnType<typeof mockFetch>) => f.find("POST", "/api/generate/estimate").length + f.find("POST", "/api/generate").length;

  it("whose key made a job: shows that job and nothing that can run or price it", async () => {
    const done = jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null } });
    const f = mockFetch({ [`GET /api/generate/${KEY}`]: () => json({ key: { status: "job", job: done } }) });
    history();
    const el = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(status(el)).toBe("Placed in the frame (mock provider: a placeholder, not a real image)"));
    expect(offered(el)).toEqual([]);
    expect(posts(f)).toBe(0);
  });

  it("whose key is unused: offers Run on its own estimate, with its key", async () => {
    const f = mockFetch({
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "unused" } }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME }) }, 202),
    });
    history();
    const el = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(button(el, "agent-estimate-run")).toBe("Run · 2 credits"));
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    expect(f.find("POST", "/api/generate")[0]!.body).toMatchObject({ approved: { key: KEY }, canvas: { frameId: FRAME } });
  });

  it.each([
    ["V-01: unknown (K0 re-priced to K1, K1 ran, the server restarted)", () => json({ key: { status: "unknown" } })],
    ["V-02: replaced by another tab, not run yet", () => json({ key: { status: "replaced" } })],
  ])("whose key is %s: expired, nothing to press, no way to mint a key", async (_, answer) => {
    const f = mockFetch({ [`GET /api/generate/${KEY}`]: answer });
    history();
    const el = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(status(el)).toBe(EXPIRED));
    await new Promise((r) => setTimeout(r, 50));
    expect(offered(el)).toEqual([]);
    expect(f.find("GET", `/api/generate/${KEY}`)).toHaveLength(1);
    expect(posts(f)).toBe(0);
  });

  // W1-B2 lead fix: a lost start's answer, a reload, then a failed read must not say "expired" over a job that may run.
  it("whose key is not readable: not confirmed, nothing to press, read again until the key answers with its job", async () => {
    keyTiming.backoffMs = 20;
    const done = jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null } });
    let up = false;
    const f = mockFetch({ [`GET /api/generate/${KEY}`]: () => (up ? json({ key: { status: "job", job: done } }) : json({ error: "down" }, 503)) });
    history();
    const el = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(status(el)).toBe("Not confirmed. It may have started. Checking…"));
    expect(offered(el)).toEqual([]);
    up = true;
    await waitFor(() => expect(status(el)).toMatch(/^Placed in the frame/));
    expect(offered(el)).toEqual([]);
    expect(posts(f)).toBe(0);
  });

  it("with no key: expired, nothing to press", () => {
    mockFetch({});
    render(<Part part={{ ...part, estimate: { ...stored, approvalKey: undefined } }} live={false} />);
    const el = screen.getByTestId("agent-estimate-card");
    expect(status(el)).toBe(EXPIRED);
    expect(offered(el)).toEqual([]);
  });

  it("a Run refused because the key already made a job shows that job instead of asking for a new price", async () => {
    const done = jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null } });
    const f = mockFetch({
      "POST /api/generate": () => json({ error: "the estimate changed", code: "estimate_changed" }, 409),
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "job", job: done } }),
    });
    render(<Part part={part} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await within(el).findByTestId("gen-level");
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(status(el)).toMatch(/^Placed in the frame/));
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
  });

  it("V-03: a Run refused because another tab priced the key again: one status read, then expired, nothing posted after", async () => {
    const f = mockFetch({
      "POST /api/generate": () => json({ error: "this estimate was priced again; run the new one", code: "estimate_changed" }, 409),
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "replaced" } }),
    });
    render(<Part part={part} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await within(el).findByTestId("gen-level");
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(status(el)).toBe(EXPIRED));
    await new Promise((r) => setTimeout(r, 50));
    expect(offered(el)).toEqual([]);
    expect(f.find("GET", `/api/generate/${KEY}`)).toHaveLength(1);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(0);
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("V-03: a re-price refused because the key is retired: one status read, then expired, no retry", async () => {
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ error: "This estimate was already priced again in another place. Ask for a new estimate." }, 409),
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "replaced" } }),
    });
    render(<Part part={part} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await within(el).findByTestId("gen-level");
    fireEvent.change(within(el).getByTestId("gen-level"), { target: { value: "0" } });
    await waitFor(() => expect(status(el)).toBe(EXPIRED));
    await new Promise((r) => setTimeout(r, 400));
    expect(offered(el)).toEqual([]);
    expect(replacesOf(f.find("POST", "/api/generate/estimate")[0])).toBe(KEY);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1);
    expect(f.find("GET", `/api/generate/${KEY}`)).toHaveLength(1);
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
  });

  it("V-03: a re-price refused because the key already made a job: one status read, then that job", async () => {
    const done = jobOf({ credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null } });
    const f = mockFetch({
      "POST /api/generate": () => json({ error: "the daily cap is reached", code: "daily_cap" }, 429),
      "POST /api/generate/estimate": () => json({ error: "This estimate already made a picture. Ask for a new estimate." }, 409),
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "job", job: done } }),
    });
    render(<Part part={part} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await within(el).findByTestId("gen-level");
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(button(el, "agent-estimate-run")).toBe("Check price"));
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(status(el)).toBe("Placed in the frame (mock provider: a placeholder, not a real image)"));
    expect(offered(el)).toEqual([]);
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1);
    expect(f.find("GET", `/api/generate/${KEY}`)).toHaveLength(1);
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("a second re-price names the newest key, not the card's first one", async () => {
    let runs = 0;
    const f = mockFetch({
      "POST /api/generate": () => (++runs === 1 ? json({ error: "the price changed", code: "estimate_changed" }, 409) : json({ error: "the daily cap is reached", code: "daily_cap" }, 429)),
      [`GET /api/generate/${KEY}`]: () => json({ key: { status: "unused" } }),
      "POST /api/generate/estimate": () => json({ estimate: { ...stored, approvalKey: f.find("POST", "/api/generate/estimate").length === 1 ? K1 : "a_" + "2".repeat(32) } }),
    });
    render(<Part part={part} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await within(el).findByTestId("gen-level");
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    // 409, the key is unused: priced again, retiring the card's key.
    await waitFor(() => expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1));
    expect(replacesOf(f.find("POST", "/api/generate/estimate")[0])).toBe(KEY);
    await waitFor(() => expect(button(el, "agent-estimate-run")).toBe("Run · 2 credits"));
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    // The run of the new key fails; Check price from the error names that new key.
    await waitFor(() => expect(button(el, "agent-estimate-run")).toBe("Check price"));
    fireEvent.click(within(el).getByTestId("agent-estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate/estimate")).toHaveLength(2));
    expect(replacesOf(f.find("POST", "/api/generate/estimate")[1])).toBe(K1);
  });

  it("a finished job of another size says so on the card", async () => {
    const done = jobOf({ provider: "higgsfield", credits: 2, canvasId: "main", nodeId: null, frameId: FRAME, status: "success", approvalKey: KEY, landing: { placed: true, reason: null }, sizeNote: "asked 2048 × 1152 px, received 2000 × 1000 px" });
    mockFetch({ [`GET /api/generate/${KEY}`]: () => json({ key: { status: "job", job: done } }) });
    history();
    const el = screen.getByTestId("agent-estimate-card");
    await waitFor(() => expect(status(el)).toBe("Placed in the frame (asked 2048 × 1152 px, received 2000 × 1000 px)"));
    expect(el.textContent).toContain("Frame kept at 1920 × 1080");
  });

  it("a live card is not read again as history when its turn ends", async () => {
    const f = mockFetch({});
    const view = render(<Part part={part} live />);
    const el = screen.getByTestId("agent-estimate-card");
    await within(el).findByTestId("gen-level");
    view.rerender(<Part part={part} live={false} />);
    await new Promise((r) => setTimeout(r, 50));
    expect(f.find("GET", `/api/generate/${KEY}`)).toHaveLength(0);
    expect(button(el, "agent-estimate-run")).toBe("Run · 2 credits");
  });
});

it("audit 15: the full four-job refusal can wrap in the 390 px estimate card and Make status pill", async () => {
  const { GenerationStatus } = await import("@/agent-ui/GenerationStatus");
  const key = "a_" + "e".repeat(32);
  const message = "4 generations are already running; start this one when one finishes";
  mockFetch({ "POST /api/generate": () => json({ error: message }, 429) });
  render(
    <div style={{ width: 390 }}>
      <Part part={{ kind: "estimate", callId: "cap", estimate: estimateOf({ approvalKey: key }), frameRequest: REQ }} live />
      <GenerationStatus flow={{ phase: "error", message }} where="canvas" onDismiss={() => {}} onClearHeld={() => {}} />
    </div>,
  );
  fireEvent.click(screen.getByTestId("agent-estimate-run"));
  const status = await screen.findByTestId("agent-estimate-status");
  await waitFor(() => expect(status.textContent).toBe(message));
  const pill = within(screen.getByTestId("generation-status")).getByText(message);
  for (const text of [status, pill]) {
    expect(text.classList.contains("truncate")).toBe(false);
    expect(text.classList.contains("whitespace-normal")).toBe(true);
  }
});

it("never starts background checks on a quote already 16 minutes old", () => {
  const key = "a_" + "7".repeat(32);
  const get = vi.fn(() => json({ key: { status: "unused" } }));
  mockFetch({ [`GET /api/generate/${key}`]: get });
  const estimate = estimateOf({ approvalKey: key, issuedAt: Date.now() - 16 * 60_000 });
  render(<Part part={{ kind: "estimate", callId: "c", estimate, frameRequest: REQ }} live />);
  fireEvent.focus(window);
  expect(get).not.toHaveBeenCalled();
});

it("skips refresh for offscreen and old unused estimates", async () => {
  const key = "a_" + "6".repeat(32);
  const get = vi.fn(() => json({key:{status:"unused"}}));
  mockFetch({[`GET /api/generate/${key}`]: get});
  let intersect!: (visible: boolean) => void;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: {isIntersecting: boolean}[]) => void) {
      intersect = visible => callback([{isIntersecting: visible}]);
    }
    observe() {}
    disconnect() {}
  });
  const estimate = estimateOf({approvalKey:key,issuedAt:Date.now()});
  render(<Part part={{kind:"estimate",callId:"c",estimate,frameRequest:REQ}} live />);
  fireEvent.focus(window);
  expect.soft(get).not.toHaveBeenCalled();
  intersect(true);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
  intersect(false);
  fireEvent.focus(window);
  expect(get).toHaveBeenCalledTimes(1);
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600_000);
  try {
    intersect(true);
    fireEvent.focus(window);
    expect(get).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});

it("names an unused target and retires Run when another client used its key", async () => {
  const key = "a_"+"4".repeat(32);
  const estimate = estimateOf({approvalKey:key,aspect:"16:9",width:2048,height:1152,frame:{id:FRAME,name:"Shot",width:1920,height:1080,crop:false,smaller:false}});
  mockFetch({[`GET /api/generate/${key}`]:()=>json({key:{status:"job",job:jobOf({approvalKey:key,status:"success"})}})});
  render(<Part part={{kind:"estimate",callId:"c",estimate,frameRequest:REQ}} live />);
  const run = screen.getByTestId("agent-estimate-run");
  fireEvent.focus(window);
  await waitFor(()=>expect(screen.queryByTestId("agent-estimate-run")).toBeNull());
  expect(run.getAttribute("aria-label")).toMatch(/16:9.*Shot/);
});

it("distinguishes canvas placement from a frame when sizes differ", async () => {
  const key = "a_" + "5".repeat(32);
  const job = jobOf({ approvalKey: key, status: "success", canvasId: "main", frameId: null,
    landing: { placed: true, reason: null }, sizeNote: "asked 2048 × 1152 px, received 2752 × 1536 px" });
  mockFetch({[`GET /api/generate/${key}`]: () => json({key:{status:"job",job}})});
  render(<Part part={{kind:"estimate", callId:"c", estimate:estimateOf({approvalKey:key}), request:{...REQ,canvas:{canvasId:"main"}}}} live={false} />);
  expect((await screen.findByText(/received 2752/)).textContent).toMatch(/^Placed on the canvas/);
});
