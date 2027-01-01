import { addShape, createCanvasDoc, createFrame, LOCAL, ops, setFrameMake } from "@stash/doc";
import { AgentContextSchema, CANVAS_ANNOTATIONS_MAX, type ChatRequest } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetAgentStores } from "@/agent-ui/store";
import { CanvasHost } from "@/canvas/CanvasHost";
import { controlledBody, fixture, json, mockFetch, ndjson } from "../agent/ui/helpers";

const el = (id: string) => screen.getByTestId(id);

function resetEnv() {
  cleanup();
  __resetAgentStores();
  vi.restoreAllMocks();
  for (const r of document.querySelectorAll("[data-agent-dock-root]")) r.remove();
}

beforeEach(() => {
  __resetAgentStores();
  localStorage.clear();
});
afterEach(resetEnv);

describe("canvas drag-to-annotate multi-note queue", () => {
  function mountCanvas(reply: () => Response | Promise<Response> = () => ndjson(fixture("chat-run.ndjson"))) {
    const http = mockFetch({
      "GET /api/agent/conversations": () => json({ conversations: [] }),
      "GET /api/items": () => json({ items: [], pageInfo: { nextCursor: null, total: 0 } }),
      "POST /api/agent/chat": reply,
    });
    const doc = createCanvasDoc();
    const siteFrameId = createFrame(doc, { makeType: "site", presetId: "site-desktop", name: "Off the Card", width: 800, height: 600, x: 0, y: 0 }, LOCAL);
    setFrameMake(doc, siteFrameId, `m_${"a".repeat(32)}`, LOCAL);
    const layerId = addShape(doc, { frameId: siteFrameId, shape: "rect", x: 100, y: 120, width: 200, height: 120 }, LOCAL);
    const cardId = ops.placeItem(doc, { itemId: "item-tiger", itemKind: "image", x: 600, y: 0, width: 260, height: 320, cache: { title: "Tiger Hero", width: 260, height: 320 } }, LOCAL);
    const viewport = { x: 720, y: 450, zoom: 1 };

    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CanvasHost canvasId="notes-test" doc={doc} initialViewport={viewport} viewportSize={{ width: 1440, height: 900 }} />
      </QueryClientProvider>,
    );
    const host = el("canvas-host");
    host.getBoundingClientRect = () => new DOMRect(0, 0, 1440, 900);
    return {
      doc,
      host,
      siteFrameId,
      layerId,
      cardId,
      requests: () => http.find("POST", "/api/agent/chat").map((c) => c.body as ChatRequest),
    };
  }

  function dragAndLog(x1: number, y1: number, x2: number, y2: number, note: string, pid = 1) {
    const surface = el("canvas-annotate-surface");
    fireEvent.pointerDown(surface, { button: 0, pointerId: pid, clientX: x1, clientY: y1 });
    fireEvent.pointerMove(surface, { button: 0, pointerId: pid, clientX: x2, clientY: y2 });
    fireEvent.pointerUp(surface, { button: 0, pointerId: pid, clientX: x2, clientY: y2 });
    const input = el("canvas-annotate-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: note } });
    fireEvent.keyDown(input, { key: "Enter" });
  }

  it("logs 6 notes across a site frame and canvas cards, edits/deletes, submits 5 together, clears, and repeats", async () => {
    const c = mountCanvas();

    // Arm directly from the closed bottom pill
    fireEvent.click(await screen.findByTestId("agent-annotate-pill"));
    expect(el("canvas-annotate-surface")).toBeTruthy();
    expect(el("canvas-annotate-banner").textContent).toContain("Click or drag any area");

    // Log 6 notes across the site frame (world -400..400, -300..300 => screen 320..1120, 150..750) and the item card (world 470..730 => screen 1190..1450)
    const entries: [number, number, number, number, string][] = [
      [420, 270, 620, 390, "Make the tiger fog billow further down"],
      [440, 420, 680, 520, "Soften the maroon to cream seam"],
      [700, 220, 860, 320, "Temporary note to delete"],
      [500, 540, 740, 640, "Tighten the How it works heading size"],
      [1210, 350, 1340, 500, "Brighten this reference card contrast"],
      [350, 180, 450, 240, "Nudge top badge padding down 8px"],
    ];
    entries.forEach(([x1, y1, x2, y2, text], idx) => dragAndLog(x1, y1, x2, y2, text, idx + 1));

    // All 6 numbered pins are on the canvas and banner shows 6 logged
    for (let i = 1; i <= 6; i++) expect(el(`canvas-annotation-pin-${i}`)).toBeTruthy();
    expect(el("canvas-annotate-banner").textContent).toContain("6 notes logged");

    // Edit note #2 via its canvas pin
    fireEvent.click(el("canvas-annotation-pin-2"));
    const editInput = el("canvas-annotate-input") as HTMLTextAreaElement;
    expect(editInput.value).toBe("Soften the maroon to cream seam");
    fireEvent.change(editInput, { target: { value: "Fade maroon smoothly into dotted cream paper" } });
    fireEvent.click(el("canvas-annotate-save"));
    expect(screen.queryByTestId("canvas-annotate-popover")).toBeNull();

    // Exit drag mode and open the bottom chat dock to inspect the queue
    fireEvent.click(el("canvas-annotate-done"));
    expect(screen.queryByTestId("canvas-annotate-surface")).toBeNull();
    expect(el("agent-annotations-pill-send").textContent).toContain("Send 6");

    fireEvent.click(el("agent-dock-toggle"));
    await waitFor(() => expect(el("agent-annotations-queue")).toBeTruthy());
    // Delete note #3 from the queue -> 5 remain
    fireEvent.click(el("agent-annotation-remove-3"));
    expect(el("agent-annotations-queue").textContent).toContain("5 canvas notes");

    // Submit all 5 notes together through the bottom chat engine with an empty composer
    fireEvent.click(el("agent-annotations-send"));
    await waitFor(() => expect(c.requests()).toHaveLength(1));

    const req = c.requests()[0]!;
    expect(AgentContextSchema.safeParse(req.context).success).toBe(true);
    expect(req.context.annotations).toHaveLength(5);
    expect(req.context.annotations!.map((a) => [a.index, a.note])).toEqual([
      [1, "Make the tiger fog billow further down"],
      [2, "Fade maroon smoothly into dotted cream paper"],
      [3, "Tighten the How it works heading size"],
      [4, "Brighten this reference card contrast"],
      [5, "Nudge top badge padding down 8px"],
    ]);
    // First note sits over the site frame and includes makeId, local coordinates, and overlapping layer
    expect(req.context.annotations![0]).toMatchObject({
      frameId: c.siteFrameId,
      frameName: "Off the Card",
      makeType: "site",
      makeId: `m_${"a".repeat(32)}`,
      layerIds: [c.layerId],
    });
    // Fourth note overlaps the Tiger Hero item card
    expect(req.context.annotations![3]!.nodeIds).toContain(c.cardId);
    // Annotated targets are merged into selectedNodeIds for agent authority
    expect(req.context.selectedNodeIds).toEqual(expect.arrayContaining([c.siteFrameId, c.cardId]));
    expect(req.message).toContain("Apply these 5 canvas notes:");
    expect(req.message).toContain("2. [Frame area");
    // Untrusted frame/item titles stay inside context.annotations, never echoed into the trusted user message
    expect(req.message).not.toContain("Off the Card");
    expect(req.message).not.toContain("Tiger Hero");

    // Queue clears once completed so the user can immediately do another round
    await waitFor(() => expect(screen.queryByTestId("agent-annotations-queue")).toBeNull());
    expect(screen.queryByTestId("canvas-annotation-pin-1")).toBeNull();

    // Round 2: press 'C' on the canvas, click a point, type a note, and Cmd+Enter to send immediately
    c.host.focus();
    fireEvent.keyDown(c.host, { key: "c" });
    const surf2 = el("canvas-annotate-surface");
    fireEvent.pointerDown(surf2, { button: 0, pointerId: 10, clientX: 520, clientY: 320 });
    fireEvent.pointerUp(surf2, { button: 0, pointerId: 10, clientX: 520, clientY: 320 });
    const inp2 = el("canvas-annotate-input");
    fireEvent.change(inp2, { target: { value: "Round two: soften headline weight" } });
    fireEvent.keyDown(inp2, { key: "Enter", metaKey: true });

    await waitFor(() => expect(c.requests()).toHaveLength(2));
    expect(c.requests()[1]!.context.annotations).toHaveLength(1);
    expect(c.requests()[1]!.context.annotations![0]).toMatchObject({ kind: "point", note: "Round two: soften headline weight" });
  });

  it("keeps new notes logged while a batch is in flight and enforces the max queue cap cleanly", async () => {
    const stream = controlledBody();
    const c = mountCanvas(() => ndjson(stream.body));

    fireEvent.click(await screen.findByTestId("agent-annotate-pill"));
    dragAndLog(420, 270, 560, 350, "Batch one note", 1);
    fireEvent.click(el("canvas-annotate-submit"));
    await waitFor(() => expect(c.requests()).toHaveLength(1));

    // While batch 1 is still streaming, log a fresh note for batch 2
    fireEvent.click(el("agent-annotate"));
    dragAndLog(600, 300, 740, 400, "New note during run", 2);
    expect(el("canvas-annotate-banner").textContent).toContain("notes logged");

    // Batch 1 starts and finishes -> only batch 1's note is cleared; the new note stays queued!
    await act(async () => {
      stream.push(JSON.stringify({ type: "start", conversationId: `c_${"b".repeat(32)}`, runId: "r_1", model: "claude-opus-5-6" }));
      stream.push(JSON.stringify({ type: "done", conversationId: `c_${"b".repeat(32)}`, answer: "Done" }));
      stream.close();
    });
    await waitFor(() => expect(el("canvas-annotate-banner").textContent).toContain("1 note logged"));
    fireEvent.click(await screen.findByTestId("agent-view"));
    await waitFor(() => expect(el("agent-annotations-queue").textContent).toContain("1 canvas note"));
    expect(el("agent-annotations-queue").textContent).toContain("New note during run");
    expect(el("agent-annotations-queue").textContent).not.toContain("Batch one note");

    // Fill to CANVAS_ANNOTATIONS_MAX and confirm extra drag shows limit notice instead of opening another popover
    fireEvent.click(el("agent-annotations-add"));
    for (let i = 2; i <= CANVAS_ANNOTATIONS_MAX; i++) {
      dragAndLog(360 + i * 10, 200, 420 + i * 10, 260, `Note ${i}`, i + 10);
    }
    const surface = el("canvas-annotate-surface");
    fireEvent.pointerDown(surface, { button: 0, pointerId: 99, clientX: 500, clientY: 500 });
    fireEvent.pointerUp(surface, { button: 0, pointerId: 99, clientX: 500, clientY: 500 });
    expect(screen.queryByTestId("canvas-annotate-popover")).toBeNull();
    expect(el("canvas-annotate-banner").textContent).toContain(`Reached ${CANVAS_ANNOTATIONS_MAX} notes`);
  });

  it("enforces strict annotation schema rules, preserves in-flight edits via rev, and supports keyboard-only note creation", async () => {
    const baseCtx = { surface: "canvas" as const, selectedNodeIds: [], itemIds: [] };
    // Box missing world.w/h is rejected
    expect(AgentContextSchema.safeParse({ ...baseCtx, annotations: [{ index: 1, note: "Fix", kind: "box", world: { x: 0, y: 0 } }] }).success).toBe(false);
    // Point with world.w is rejected
    expect(AgentContextSchema.safeParse({ ...baseCtx, annotations: [{ index: 1, note: "Fix", kind: "point", world: { x: 0, y: 0, w: 10 } }] }).success).toBe(false);
    // Duplicate indices are rejected
    expect(AgentContextSchema.safeParse({
      ...baseCtx,
      annotations: [
        { index: 1, note: "A", kind: "point", world: { x: 0, y: 0 } },
        { index: 1, note: "B", kind: "point", world: { x: 10, y: 10 } },
      ],
    }).success).toBe(false);
    // Out-of-frame local box is rejected
    expect(AgentContextSchema.safeParse({
      ...baseCtx,
      annotations: [{ index: 1, note: "A", kind: "box", world: { x: 0, y: 0, w: 20, h: 20 }, local: { x: 90, y: 0, w: 20, h: 20, frameWidth: 100, frameHeight: 100 } }],
    }).success).toBe(false);

    // Keyboard-only note creation via Add note button in top banner + preserving an edit made while submit is in flight
    const stream = controlledBody();
    const c = mountCanvas(() => ndjson(stream.body));
    fireEvent.click(await screen.findByTestId("agent-annotate-pill"));
    fireEvent.click(el("canvas-annotate-at-center"));
    const input = el("canvas-annotate-input");
    fireEvent.change(input, { target: { value: "Original keyboard note" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(el("canvas-annotation-pin-1")).toBeTruthy();

    fireEvent.click(el("canvas-annotate-submit"));
    await waitFor(() => expect(c.requests()).toHaveLength(1));
    // Edit note #1 BEFORE server emits start/done -> rev bumps, so acceptance must NOT erase the edited note
    fireEvent.click(el("canvas-annotation-pin-1"));
    fireEvent.change(el("canvas-annotate-input"), { target: { value: "Edited while in flight" } });
    fireEvent.click(el("canvas-annotate-save"));
    await act(async () => {
      stream.push(JSON.stringify({ type: "start", conversationId: `c_${"d".repeat(32)}`, runId: "r_2", model: "claude-opus-5-6" }));
      stream.push(JSON.stringify({ type: "done", conversationId: `c_${"d".repeat(32)}`, answer: "Done" }));
      stream.close();
    });
    await waitFor(() => expect(el("agent-annotations-queue").textContent).toContain("Edited while in flight"));
  });
});
