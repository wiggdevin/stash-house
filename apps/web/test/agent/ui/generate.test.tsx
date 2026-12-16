import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityProvider } from "@/agent-ui/capabilities";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { __resetKeys } from "@/agent-ui/key-state";
import { __resetAgentStores } from "@/agent-ui/store";
import { node, openMake, renderLayer } from "./layer";
import { estimateOf, JOB_ID, jobOf, json, mockFetch } from "./helpers";

beforeEach(() => {
  __resetAgentStores();
  __resetKeys();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const MEDIA = [
  { itemId: "img_1", part: null, title: "Blue hour", rightsUse: "educational" as const, commercialUse: false },
  { itemId: "u_mine", part: null, title: "My sketch", rightsUse: "owned" as const, commercialUse: true },
];

it("shows the remote-media refusal and clears it on the next prompt edit", async () => {
  const error = "source img is remote media; only library or store files can be sent";
  mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/generate/estimate": () => json({ error, code: "source_not_image" }, 422),
  });
  renderLayer({ nodes: [node("img")], selectedNodeIds: ["img"] });
  openMake();
  const prompt = screen.getByTestId("prompt-input");
  fireEvent.change(prompt, { target: { value: "first" } });
  fireEvent.click(screen.getByTestId("remix-button"));
  expect.soft((await screen.findByTestId("generation-status")).textContent).toContain(error);
  fireEvent.change(prompt, { target: { value: "next" } });
  expect(screen.queryByTestId("generation-status")).toBeNull();
});

describe("estimate confirm", () => {
  it("lists every image that leaves the machine with its rights chip", () => {
    const onRun = vi.fn();
    render(<EstimateConfirm estimate={estimateOf({ sendsMedia: MEDIA })} title="Remix 2 images" onRun={onRun} onCancel={() => {}} />);
    const box = screen.getByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-credits").textContent).toBe("2 credits");
    expect(screen.getByTestId("estimate-spend").textContent).toContain("5 of 20");
    expect(within(box).getByTestId("estimate-sends-media").textContent).toContain("These 2 images leave this machine (sent to mock)");
    const rows = within(box).getAllByTestId("estimate-media");
    expect(rows.map((r) => [r.textContent?.split("Reference")[0]?.split("Owned")[0], within(r).getByTestId("rights-chip").dataset.rights])).toEqual([
      ["Blue hour", "educational"],
      ["My sketch", "owned"],
    ]);
    const run = screen.getByTestId("estimate-run") as HTMLButtonElement;
    expect(run.disabled).toBe(false);
    fireEvent.click(run);
    expect(onRun).toHaveBeenCalledOnce();
  });

  it("disables Run and shows the reason when the estimate is not allowed", () => {
    const onRun = vi.fn();
    render(
      <EstimateConfirm
        estimate={estimateOf({ allowed: false, spentToday: 19, reason: "Today's cap of 20 credits would be passed." })}
        title="Generate an image"
        onRun={onRun}
        onCancel={() => {}}
      />,
    );
    const run = screen.getByTestId("estimate-run") as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    fireEvent.click(run);
    expect(onRun).not.toHaveBeenCalled();
    expect(screen.getByTestId("estimate-reason").textContent).toBe("Today's cap of 20 credits would be passed.");
    expect(screen.getByTestId("estimate-confirm").dataset.allowed).toBe("false");
  });

  it("Escape cancels", () => {
    const onCancel = vi.fn();
    render(<EstimateConfirm estimate={estimateOf()} title="Generate" onRun={() => {}} onCancel={onCancel} />);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

describe("canvas prompt bar", () => {
  it.each(["prompt-generate", "remix-button"])("keeps the %s estimate target above the bottom rail", async (button) => {
    const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf() }) });
    renderLayer({
      railHeight: 56, viewport: { x: 0, y: 0, zoom: 1 },
      nodes: [node("img", { left: 100, top: 750 })], selectedNodeIds: ["img"],
    });
    openMake();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(screen.getByTestId(button));
    await screen.findByTestId("estimate-confirm");
    const y = button === "prompt-generate" ? (768 - 56) / 2 : 768 - 56 - 24;
    expect(f.find("POST", "/api/generate/estimate")[0]!.body).toMatchObject({ canvas: { y } });
    expect(f.find("POST", "/api/generate")).toHaveLength(0);
  });

  it("estimates first, then POSTs /api/generate with maxCredits and the canvas target, and follows the job", async () => {
    let polls = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ credits: 7 }) }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 7, canvasId: "main", nodeId: "n_ph" }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: polls++ ? "success" : "in_progress" }) }),
    });
    renderLayer({ viewport: { x: 640, y: 400, zoom: 2 } });
    openMake();
    const bar = screen.getByTestId("prompt-bar");
    fireEvent.change(within(bar).getByTestId("prompt-input"), { target: { value: "a red chair" } });
    fireEvent.click(within(bar).getByTestId("prompt-generate"));

    const confirm = await screen.findByTestId("estimate-confirm");
    expect(confirm.getAttribute("aria-label")).toBe("Generate an image: confirm cost");
    expect(f.find("POST", "/api/generate")).toHaveLength(0); // nothing runs before Run
    const est = f.find("POST", "/api/generate/estimate")[0]!.body as Record<string, unknown>;
    expect(est).toMatchObject({ mode: "generate", prompt: "a red chair", sources: [], canvas: { canvasId: "main" } });

    fireEvent.click(screen.getByTestId("estimate-run"));
    await waitFor(() => expect(f.find("POST", "/api/generate")).toHaveLength(1));
    const body = f.find("POST", "/api/generate")[0]!.body as { maxCredits: number; canvas: { canvasId: string; x: number; y: number } };
    expect(body.maxCredits).toBe(7);
    // The middle of the view in world units: screen centre minus pan, over zoom (jsdom window 1024 x 768).
    expect(body.canvas).toEqual({ canvasId: "main", x: Math.round((1024 / 2 - 640) / 2), y: Math.round((768 / 2 - 400) / 2) });
    expect(screen.queryByTestId("estimate-confirm")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("generation-status").textContent).toContain("Placeholder only"), { timeout: 4000 });
    await waitFor(() => expect((screen.getByTestId("prompt-input") as HTMLInputElement).value).toBe(""));
    expect(f.find("GET", `/api/generate/${JOB_ID}`).length).toBeGreaterThanOrEqual(2);
  });

  it("asks again when the price changed (409) instead of running", async () => {
    let estimates = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ credits: estimates++ ? 3 : 2 }) }),
      "POST /api/generate": () => json({ error: "estimate changed", code: "estimate_changed" }, 409),
    });
    renderLayer();
    openMake();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    fireEvent.click(await screen.findByTestId("estimate-run"));
    await waitFor(() => expect(screen.getByTestId("estimate-credits").textContent).toBe("3 credits"));
    expect(screen.getByTestId("estimate-confirm").textContent).toContain("The estimate changed");
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("shows Remix only for image nodes and video nodes with a poster, and remixes those nodes", async () => {
    const nodes = [
      node("img"),
      node("vid", { itemKind: "video" }),
      node("vid-bare", { itemKind: "video", cache: { title: "No poster", cover: null, width: 400, height: 300 } }),
      node("font", { itemKind: "font-family" }),
      node("ph", { genStatus: "in_progress" }),
      node("part", { itemKind: "image", itemId: "kit-1", part: "assets[2]" }),
    ];
    mockFetch({});
    const remix = () => screen.queryByTestId("remix-button");

    const cases: [string[], boolean][] = [
      [[], false],
      [["img"], true],
      [["vid"], true],
      [["vid-bare"], false],
      [["font"], false],
      [["ph"], false],
      [["font", "vid-bare"], false],
      [["font", "img"], true],
    ];
    for (const [ids, shown] of cases) {
      cleanup();
      renderLayer({ nodes, selectedNodeIds: ids });
      openMake();
      expect(!!remix(), ids.join(",")).toBe(shown);
    }

    cleanup();
    const f = mockFetch({ "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: [] }) }) });
    renderLayer({ nodes, selectedNodeIds: ["img", "font", "part", "vid"] });
    openMake();
    expect(remix()!.getAttribute("aria-label")).toBe("Remix 3 selected images");
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "at dusk" } });
    fireEvent.click(remix()!);
    await screen.findByTestId("estimate-confirm");
    expect(screen.getByTestId("estimate-confirm").getAttribute("aria-label")).toBe("Remix 3 images: confirm cost");
    const req = f.find("POST", "/api/generate/estimate")[0]!.body as { mode: string; sources: unknown[]; canvas: { x: number } };
    expect(req.mode).toBe("remix");
    expect(req.sources).toEqual([
      { itemId: "item-img", part: null },
      { itemId: "kit-1", part: "assets[2]" },
      { itemId: "item-vid", part: null },
    ]);
    expect(req.canvas.x).toBe(100 + 200); // right of the remixed nodes
  });

  it("clicks on the layer do not reach the canvas host", () => {
    const onDown = vi.fn();
    mockFetch({});
    const { container } = renderLayer();
    const host = container.parentElement!;
    host.addEventListener("pointerdown", onDown);
    fireEvent.pointerDown(screen.getByTestId("agent-dock-toggle"));
    openMake();
    fireEvent.pointerDown(screen.getByTestId("prompt-input"));
    expect(onDown).not.toHaveBeenCalled();
  });
});

it("every canvas-layer control has a testid and an accessible name (dock open, confirm shown)", async () => {
  mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    "POST /api/generate/estimate": () => json({ estimate: estimateOf({ sendsMedia: MEDIA }) }),
  });
  renderLayer({ nodes: [node("img")], selectedNodeIds: ["img"] });
  openMake();
  await screen.findByTestId("agent-dock");
  fireEvent.click(screen.getByTestId("agent-expand"));
  fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "x" } });
  fireEvent.click(screen.getByTestId("remix-button"));
  await screen.findByTestId("estimate-confirm");
  const controls = [...document.body.querySelectorAll("button,a[href],input,textarea,select,[role=switch]")];
  expect(controls.length).toBeGreaterThan(8);
  expect(controls.filter((el) => !el.getAttribute("data-testid")).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
  const named = (el: Element) =>
    (el.getAttribute("aria-label") || el.getAttribute("title") || (el.id && document.querySelector(`label[for="${el.id}"]`)?.textContent) || el.textContent || "").trim();
  expect(controls.filter((el) => !named(el)).map((el) => el.outerHTML.slice(0, 80))).toEqual([]);
});

// Neon review BLOCK 3: two Run clicks before React re-renders must not start two paid jobs.
describe("useGeneration re-entry", () => {
  it("starts one job for two run() calls inside one act()", async () => {
    const { act, renderHook } = await import("@testing-library/react");
    const { useGeneration } = await import("@/agent-ui/useGeneration");
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ credits: 2 }) }),
      "POST /api/generate": () => json({ job: jobOf({ credits: 2 }) }, 202),
      "GET /api/generate/*": () => json({ job: jobOf({ status: "success" }) }),
    });
    const { result } = renderHook(() => useGeneration({ pollMs: 1 }));
    await act(() => result.current.ask({ mode: "generate", prompt: "a red chair", sources: [] }));
    expect(result.current.flow.phase).toBe("confirm");
    await act(async () => {
      void result.current.run();
      void result.current.run();
    });
    await waitFor(() => expect(result.current.flow.phase).toBe("done"));
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });
});

describe("single-run recovery", () => {
  const key = "a_" + "9".repeat(32);
  const request = { mode: "generate" as const, prompt: "a paid confirmation", sources: [] };

  it.each(["job", "unused", "unknown"] as const)("audit 3: reload keeps an uncertain submitted key until the server reports %s", async (outcome) => {
    const { act, renderHook } = await import("@testing-library/react");
    const { useGeneration } = await import("@/agent-ui/useGeneration");
    const { keyTiming } = await import("@/agent-ui/key-state");
    sessionStorage.clear();
    __resetKeys();
    keyTiming.backoffMs = 5;
    let answer = false;
    let attempts = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => ++attempts === 1 ? Promise.reject(new Error("lost response")) : json({ job: jobOf({ status: "success", approvalKey: key }) }, 202),
      [`GET /api/generate/${key}`]: () => !answer ? json({ error: "temporarily unavailable" }, 503) : json({
        key: outcome === "job" ? { status: "job", job: jobOf({ status: "success", approvalKey: key }) } : { status: outcome },
      }),
    });
    const first = renderHook(() => useGeneration({ scope: "test-reload" }));
    await act(() => first.result.current.ask(request));
    await act(() => first.result.current.run());
    expect(first.result.current.flow.phase).toBe("held");
    first.unmount();
    __resetKeys();
    keyTiming.backoffMs = 5;
    const reloaded = renderHook(() => useGeneration({ scope: "test-reload" }));
    await waitFor(() => expect(reloaded.result.current.flow.phase).toBe("held"));
    await act(() => reloaded.result.current.ask(request));
    expect(f.find("POST", "/api/generate/estimate")).toHaveLength(1);
    answer = true;
    if (outcome === "unknown") {
      await waitFor(() => expect(reloaded.result.current.flow).toMatchObject({
        phase: "error", expired: true, message: "This estimate expired. Get a new estimate.",
      }));
      expect(Object.keys(sessionStorage).filter((k) => k.startsWith("stash.gen.submitted:"))).toEqual([]);
      await act(() => reloaded.result.current.ask(request));
      expect(reloaded.result.current.flow.phase).toBe("confirm");
    } else {
      await waitFor(() => expect(reloaded.result.current.flow.phase).toBe(outcome === "job" ? "done" : "retry"));
    }
    if (outcome === "unused") {
      await act(() => reloaded.result.current.retry());
      expect(f.find("POST", "/api/generate").map((call) => call.body)).toEqual([f.find("POST", "/api/generate")[0]!.body, f.find("POST", "/api/generate")[0]!.body]);
    } else {
      expect(f.find("POST", "/api/generate")).toHaveLength(1);
    }
    sessionStorage.clear();
    __resetKeys();
  });

  it("releases a submitted Run rejected as expired when the server reports an unknown key", async () => {
    const { act, renderHook } = await import("@testing-library/react");
    const { useGeneration } = await import("@/agent-ui/useGeneration");
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => json({ error: "this estimate has expired", code: "estimate_changed" }, 409),
      [`GET /api/generate/${key}`]: () => json({ key: { status: "unknown" } }),
    });
    const { result } = renderHook(() => useGeneration({ scope: "canvas:test-expired" }));
    await act(() => result.current.ask(request));
    await act(() => result.current.run());

    expect(result.current.flow).toMatchObject({ phase: "error", expired: true, message: "This estimate expired. Get a new estimate." });
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith("stash.gen.submitted:"))).toEqual([]);
    await act(() => result.current.ask(request));
    expect(result.current.flow.phase).toBe("confirm");
    expect(f.find("POST", "/api/generate")).toHaveLength(1);
  });

  it("dismisses a Retry refused by the daily cap and permits a new Make estimate", async () => {
    const { keyTiming } = await import("@/agent-ui/key-state");
    keyTiming.backoffMs = 5;
    let canRead = false;
    let attempts = 0;
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => ++attempts === 1 ? Promise.reject(new Error("lost response"))
        : json({ error: "daily cap reached", code: "cap_exceeded" }, 402),
      [`GET /api/generate/${key}`]: () => canRead ? json({ key: { status: "unused" } })
        : json({ error: "temporarily unavailable" }, 503),
    });
    renderLayer();
    openMake();
    fireEvent.change(screen.getByTestId("prompt-input"), { target: { value: "a chair" } });
    fireEvent.click(screen.getByTestId("prompt-generate"));
    fireEvent.click(await screen.findByTestId("estimate-run"));

    await waitFor(() => expect(screen.getByTestId("generation-status").textContent).toContain("may have started"));
    expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
    canRead = true;
    fireEvent.click(await screen.findByRole("button", { name: "Retry Run" }));
    await waitFor(() => expect(screen.getByTestId("generation-status").textContent).toContain("Today's generation cap is reached."));
    fireEvent.click(within(screen.getByTestId("generation-status")).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByTestId("generation-status")).toBeNull();
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith("stash.gen.submitted:"))).toEqual([]);
    fireEvent.click(screen.getByTestId("prompt-generate"));
    await screen.findByTestId("estimate-run");
    expect(f.find("POST", "/api/generate")).toHaveLength(2);
  });

  it.each([
    { changed: "workspace", authorityKey: JSON.stringify(["other", "owner"]) },
    { changed: "actor", authorityKey: JSON.stringify(["personal", "someone-else"]) },
    { changed: "open-mode owner", authorityKey: null, openActorKey: JSON.stringify(["personal", "someone-else"]) },
  ])("isolates a saved confirmation after a change of $changed", async (next) => {
    const { act, renderHook } = await import("@testing-library/react");
    const { useGeneration } = await import("@/agent-ui/useGeneration");
    const original = JSON.stringify(["personal", "owner"]);
    const before = next.authorityKey === null ? { authorityKey: null, openActorKey: original } : { authorityKey: original };
    const f = mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => Promise.reject(new Error("lost response")),
      [`GET /api/generate/${key}`]: () => json({ key: { status: "unused" } }),
    });
    const mount = (identity: Omit<typeof next, "changed">) => renderHook(() => useGeneration({ scope: "library" }), {
      wrapper: ({ children }) => <AgentCapabilityProvider capabilities={{ agent: true, generation: true, ...identity }}>{children}</AgentCapabilityProvider>,
    });
    const first = mount(before);
    await act(() => first.result.current.ask(request));
    await act(() => first.result.current.run());
    first.unmount();
    __resetKeys();

    const other = mount(next);
    expect(other.result.current.flow.phase).toBe("idle");
    expect(f.find("GET", `/api/generate/${key}`)).toHaveLength(0);
    other.unmount();
    const originalActor = mount(before);
    await waitFor(() => expect(originalActor.result.current.flow.phase).toBe("retry"));
    expect(f.find("GET", `/api/generate/${key}`)).toHaveLength(1);
  });

  it("audit 13: a failed single-job poll retains the accepted job and follows it to success", async () => {
    const { act, renderHook } = await import("@testing-library/react");
    const { useGeneration } = await import("@/agent-ui/useGeneration");
    let finish!: () => void;
    const resultReady = new Promise<void>((resolve) => { finish = resolve; });
    let polls = 0;
    mockFetch({
      "POST /api/generate/estimate": () => json({ estimate: estimateOf({ approvalKey: key }) }),
      "POST /api/generate": () => json({ job: jobOf({ approvalKey: key }) }, 202),
      [`GET /api/generate/${JOB_ID}`]: async () => ++polls === 1
        ? json({ error: "temporarily unavailable" }, 503)
        : (await resultReady, json({ job: jobOf({ status: "success", approvalKey: key }) })),
    });
    const { result } = renderHook(() => useGeneration({ scope: "test-poll", pollMs: 20 }));
    await act(() => result.current.ask(request));
    await act(() => result.current.run());
    try {
      await waitFor(() => expect(result.current.flow).toMatchObject({ phase: "running", unknown: true, job: { id: JOB_ID } }));
    } finally {
      finish();
    }
    await waitFor(() => expect(result.current.flow).toMatchObject({ phase: "done", job: { id: JOB_ID, status: "success" } }), { timeout: 4000 });
    __resetKeys();
  });
});
