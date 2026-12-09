import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EstimateConfirm } from "@/agent-ui/EstimateConfirm";
import { __resetAgentStores } from "@/agent-ui/store";
import { node, openMake, renderLayer } from "./layer";
import { estimateOf, JOB_ID, jobOf, json, mockFetch } from "./helpers";

beforeEach(() => __resetAgentStores());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const MEDIA = [
  { itemId: "img_1", part: null, title: "Blue hour", rightsUse: "educational" as const, commercialUse: false },
  { itemId: "u_mine", part: null, title: "My sketch", rightsUse: "owned" as const, commercialUse: true },
];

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
    expect(screen.getByTestId("estimate-confirm").textContent).toContain("The price changed");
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
