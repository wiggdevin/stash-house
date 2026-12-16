import { addShape, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, remove, resizeFrame, setLocked } from "@stash/doc";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CanvasHost } from "@/canvas/CanvasHost";
import { motionPlayer } from "@/maker/motion/player";
import { __resetAgentStores } from "@/agent-ui/store";
import { RemixPopover } from "@/agent-ui/RemixPopover";
import { dockThreadActions } from "@/agent-ui/thread-actions";
import { CONV, controlledBody, fixture, json, mockFetch, ndjson } from "../agent/ui/helpers";

afterEach(() => {
  cleanup();
  motionPlayer().close();
  vi.unstubAllGlobals();
  __resetAgentStores();
  localStorage.clear();
});

const el = screen.getByTestId;
const send = () => fireEvent.keyDown(el("agent-composer"), { key: "Enter" });
const draft = () => (el("agent-composer") as HTMLTextAreaElement).value;
const message = "Put an X here";
const chat = "/api/agent/chat";

const scope = { type: "canvas", canvasId: "point" } as const;
const conversation = { id: CONV, scope: "canvas:point", title: "Other chat", createdAt: "", updatedAt: "" };

async function arm(zoom = 1, reply: () => Response | Promise<Response> = () => ndjson(fixture("chat-run.ndjson"))) {
  const http = mockFetch({
    "GET /api/agent/conversations": () => json({ conversations: [] }),
    [`GET /api/agent/conversations/${CONV}`]: () => json({ conversation, messages: [] }),
    [`POST ${chat}`]: reply,
  });
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: zoom === 2 ? "motion" : "ad", presetId: "custom", width: 840, height: 600, x: -180, y: -25 }, LOCAL);
  const dot = { frameId, shape: "ellipse" as const, x: 620, y: 296, width: 44, height: 44 };
  const below = addShape(doc, dot, LOCAL);
  const layerId = addShape(doc, dot, LOCAL);
  setLocked(doc, [addShape(doc, dot, LOCAL)], true, LOCAL);
  const viewport = { x: 451, y: 332, zoom };
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <CanvasHost canvasId="point" doc={doc} initialViewport={viewport} viewportSize={{ width: 1440, height: 900 }} />
  </QueryClientProvider>);
  const host = el("canvas-host");
  host.getBoundingClientRect = () => new DOMRect(27, 39, 1440, 900);
  const frame = el(`maker-frame-${frameId}`);
  const pointer = { pointerId: 1, button: 0, clientX: 27 + viewport.x + 42 * zoom, clientY: 39 + viewport.y - 7 * zoom };
  fireEvent.pointerDown(frame, pointer);
  fireEvent.pointerUp(host, pointer);
  fireEvent.click(el("agent-dock-toggle"));
  await waitFor(() => expect(el("agent-dock").dataset.thread).toBe("empty"));
  fireEvent.change(el("agent-composer"), { target: { value: message } });
  const snapshot = () => [getFrame(doc, frameId), ...frameChildren(doc, frameId)];
  const before = snapshot();
  fireEvent.click(el("agent-point"));
  const surface = el("canvas-point-surface");
  return { doc, frameId, layerId, below, pointer, host, surface, frame, snapshot, before,
    requests: () => http.find("POST", chat).map(c => c.body) };
}

async function setup(...args: Parameters<typeof arm>) {
  const fixture = await arm(...args);
  const { surface, pointer, snapshot, before, frame } = fixture;
  fireEvent.pointerDown(surface, pointer);
  fireEvent.pointerUp(surface, pointer);
  expect(snapshot()).toEqual(before);
  expect(frame.dataset.selected).toBe("true");
  expect(screen.queryByTestId("canvas-point-surface")).toBeNull();
  expect(el("agent-point-chip").textContent).toContain("642, 318");
  return fixture;
}

it("preserves the point request bytes apart from generated ids", async () => {
  const { frameId, layerId, requests } = await setup();
  send();
  await waitFor(() => expect(requests()).toHaveLength(1));
  expect(JSON.stringify(requests()[0]).replaceAll(frameId, "FRAME").replaceAll(layerId, "DOT")).toMatchInlineSnapshot(`"{"scope":{"type":"canvas","canvasId":"point"},"message":"Put an X here","context":{"surface":"canvas","selectedNodeIds":["FRAME"],"itemIds":[],"viewport":{"x":451,"y":332,"zoom":1},"visible":{"x":-363,"y":-308,"width":912,"height":720}},"model":"claude-opus-5-5","mark":{"frameId":"FRAME","width":840,"height":600,"x":642,"y":318,"layerId":"DOT"}}"`);
});

it.each([0.75, 2])("marks one panned frame at %sx and sends only once", async zoom => {
  const { frameId, layerId, requests } = await setup(zoom);
  send();
  await waitFor(() => expect(screen.queryByTestId("agent-point-chip")).toBeNull());
  expect(requests()[0]).toMatchObject({ context: { selectedNodeIds: [frameId] }, mark: { frameId, layerId, width: 840, height: 600, x: 642, y: 318 } });
  expect(requests()[0]).not.toHaveProperty("context.mark");
  fireEvent.change(el("agent-composer"), { target: { value: "Next" } });
  send();
  await waitFor(() => expect(requests()).toHaveLength(2));
  expect(requests()[1]).not.toHaveProperty("mark");
});

it("Escape closes Remix and keeps a placed point", async () => {
  await setup();
  render(<QueryClientProvider client={new QueryClient()}>
    <RemixPopover sources={[{ itemId: "u_a", part: null }]} placement="down" />
  </QueryClientProvider>);
  fireEvent.click(el("remix-button"));
  fireEvent.keyDown(el("remix-prompt-input"), { key: "Escape" });
  expect(screen.queryByTestId("remix-prompt")).toBeNull();
  expect(el("agent-point-chip").textContent).toContain("642, 318");
});

it("Point reports its armed state and Escape disarms before the host clears selection", async () => {
  const { host, frameId } = await setup();
  fireEvent.click(el("agent-point-chip"));
  fireEvent.click(el("agent-point"));
  expect(el("agent-point").getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(host, { key: "Escape" });
  expect(screen.queryByTestId("canvas-point-surface")).toBeNull();
  expect(el("agent-point").getAttribute("aria-pressed")).toBe("false");
  expect(el(`maker-frame-${frameId}`).dataset.selected).toBe("true");
});

it("Escape keeps the draft and the next unarmed drag moves the layer", async () => {
  const { doc, frameId, layerId, pointer, host } = await setup();
  host.focus();
  fireEvent.keyDown(host, { key: "Escape" });
  expect(draft()).toBe(message);
  expect(screen.queryByTestId("agent-point-chip")).toBeNull();
  const left = () => frameChildren(doc, frameId).find(n => n.id === layerId)!.left;
  const start = left();
  fireEvent.pointerDown(el(`maker-node-${layerId}`), pointer);
  const moved = { ...pointer, clientX: pointer.clientX + 60 };
  fireEvent.pointerMove(host, moved);
  fireEvent.pointerUp(host, moved);
  expect(left()).toBeGreaterThan(start);
});

it.each(["delete", "resize"])("refuses a stale mark after %s with draft intact", async change => {
  const { doc, frameId, requests } = await setup();
  act(() => change === "delete" ? remove(doc, [frameId], LOCAL) : resizeFrame(doc, frameId, { width: 900 }, LOCAL));
  send();
  expect(el("agent-send-notice").textContent).toMatch(/frame/i);
  expect(requests()).toHaveLength(0);
  expect(draft()).toBe(message);
});

it.each([400, 409])("keeps mark and draft after HTTP %s, then accepts a retry", async status => {
  let count = 0;
  const { requests } = await setup(1, () => count++ ? ndjson(fixture("chat-run.ndjson")) :
    json({ type: "error", code: status === 409 ? "busy" : "bad_input", message: "Frame changed" }, status));
  send();
  await waitFor(() => expect(draft()).toBe(message));
  expect(el("agent-point-chip")).toBeTruthy();
  expect(el("agent-send-notice").textContent).toMatch(/Frame changed|another tab/);
  send();
  await waitFor(() => expect(screen.queryByTestId("agent-point-chip")).toBeNull());
  expect(requests()[1]).toHaveProperty("mark.x", 642);
});

it("removing a chip keeps the draft, and a paused motion preview cannot be marked", async () => {
  const { frameId } = await setup(2);
  fireEvent.click(el("agent-point-chip"));
  expect(draft()).toBe(message);
  expect(screen.queryByTestId("canvas-point")).toBeNull();
  act(() => motionPlayer().open("point", frameId, 4, 1));
  expect(screen.queryByTestId("agent-point")).toBeNull();
  act(() => motionPlayer().close());
  expect(el("agent-point")).toBeTruthy();
});

it("switching to another thread clears the point", async () => {
  await setup();
  await act(async () => expect(await dockThreadActions(scope)!.open(conversation)).toBe("opened"));
  expect(screen.queryByTestId("canvas-point")).toBeNull();
  expect(screen.queryByTestId("agent-point-chip")).toBeNull();
});

it("New chat clears a point even before the first thread has an id", async () => {
  await setup();
  act(() => dockThreadActions(scope)!.newChat());
  expect(screen.queryByTestId("canvas-point")).toBeNull();
});

it("Stop before acceptance clears the point with the discarded draft", async () => {
  const body = controlledBody();
  const { requests } = await setup(1, () => ndjson(body.body));
  send();
  await waitFor(() => expect(requests()).toHaveLength(1));
  await act(async () => { fireEvent.click(el("agent-stop")); });
  expect(body.cancelled).toBe(true);
  expect(draft()).toBe("");
  expect(screen.queryByTestId("canvas-point")).toBeNull();
  expect(screen.queryByTestId("agent-point-chip")).toBeNull();
});

it("accepting an earlier send leaves a replacement point intact", async () => {
  let finish!: (r: Response) => void;
  const waiting = new Promise<Response>(resolve => { finish = resolve; });
  const { pointer, requests } = await setup(1, () => waiting);
  send();
  await waitFor(() => expect(requests()).toHaveLength(1));
  fireEvent.click(el("agent-point-chip"));
  fireEvent.click(el("agent-point"));
  const surface = el("canvas-point-surface");
  const next = { ...pointer, clientX: pointer.clientX + 80 };
  fireEvent.pointerDown(surface, next);
  fireEvent.pointerUp(surface, next);
  await act(async () => finish(ndjson(fixture("chat-run.ndjson"))));
  fireEvent.click(await screen.findByTestId("agent-view"));
  expect(el("canvas-point").textContent).toContain("722, 318");
  expect(el("agent-point-chip").textContent).toContain("722, 318");
});

it("a pinch on the armed surface zooms the host and consumes no point", async () => {
  const { pointer, host } = await setup();
  fireEvent.click(el("agent-point-chip"));
  fireEvent.click(el("agent-point"));
  const surface = el("canvas-point-surface");
  const finger = { ...pointer, pointerType: "touch" };
  fireEvent.pointerDown(surface, finger);
  fireEvent.pointerDown(surface, { ...finger, pointerId: 2, clientX: finger.clientX + 100 });
  fireEvent.pointerMove(host, { ...finger, pointerId: 2, clientX: finger.clientX + 200 });
  fireEvent.pointerUp(host, { ...finger, pointerId: 2 });
  fireEvent.pointerUp(surface, finger);
  expect(el("canvas-world").style.transform).toContain("scale(2)");
  expect(el("canvas-point-surface")).toBeTruthy();
  expect(screen.queryByTestId("agent-point-chip")).toBeNull();
});

function dragBox({ surface, pointer }: Awaited<ReturnType<typeof arm>>, dx: number, dy: number) {
  const end = { ...pointer, clientX: pointer.clientX + dx, clientY: pointer.clientY + dy };
  fireEvent.pointerDown(surface, pointer);
  fireEvent.pointerMove(surface, end);
  fireEvent.pointerUp(surface, end);
}

it.each([0.75, 2])("normalises four box directions at %sx without edits and sends only once", async zoom => {
  const f = await arm(zoom);
  const { frame, frameId, layerId, below, pointer, before, snapshot, requests } = f;
  for (const [dx, dy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
    if (screen.queryByTestId("agent-point-chip")) {
      fireEvent.click(el("agent-point-chip"));
      fireEvent.click(el("agent-point"));
    }
    const surface = el("canvas-point-surface");
    const corner = (sign: number) => ({
      ...pointer, clientX: pointer.clientX + sign * dx * 32 * zoom, clientY: pointer.clientY + sign * dy * 16 * zoom,
    });
    fireEvent.pointerDown(surface, corner(-1));
    fireEvent.pointerMove(surface, corner(1));
    expect(screen.queryByTestId("canvas-point")?.textContent).toBe("610, 302 · 64 × 32");
    expect(snapshot()).toEqual(before);
    expect(screen.queryByTestId("canvas-marquee")).toBeNull();
    fireEvent.pointerUp(surface, corner(1));
    expect(el("agent-point-chip").textContent).toContain("610, 302 · 64 × 32");
    expect(snapshot()).toEqual(before);
    expect(frame.dataset.selected).toBe("true");
  }
  send();
  await waitFor(() => expect(screen.queryByTestId("agent-point-chip")).toBeNull());
  expect(requests()[0]).toMatchObject({ context: { selectedNodeIds: [frameId] },
    mark: { kind: "box", frameId, width: 840, height: 600, x: 610, y: 302, w: 64, h: 32, layerIds: [layerId, below] } });
  expect(requests()[0]).not.toHaveProperty("context.mark");
  fireEvent.change(el("agent-composer"), { target: { value: "Next" } });
  send();
  await waitFor(() => expect(requests()).toHaveLength(2));
  expect(requests()[1]).not.toHaveProperty("mark");
});

it("clamps a drag outside the frame and caps overlapping hints at 16", async () => {
  const f = await arm();
  const ids: string[] = [];
  act(() => {
    for (let i = 0; i < 18; i++) ids.push(addShape(f.doc, {
      frameId: f.frameId, shape: "ellipse", x: 656, y: 324, width: 12, height: 12,
    }, LOCAL));
  });
  dragBox(f, 500, 400);
  send();
  await waitFor(() => expect(f.requests()).toHaveLength(1));
  expect(f.requests()[0]).toHaveProperty("mark", expect.objectContaining({ x: 642, y: 318, w: 198, h: 282, layerIds: ids.reverse().slice(0, 16) }));
});

it("uses the release distance in screen pixels even after a long excursion", async () => {
  const { surface, pointer } = await arm(2);
  fireEvent.pointerDown(surface, pointer);
  fireEvent.pointerMove(surface, { ...pointer, clientX: pointer.clientX + 70 });
  fireEvent.pointerUp(surface, { ...pointer, clientX: pointer.clientX + 4 });
  expect(screen.queryByTestId("agent-point-chip")?.textContent).toBe("644, 318");
});

it("Escape cancels the drag, ignores release and stays armed until the next Escape", async () => {
  const { surface, pointer, host } = await arm();
  fireEvent.pointerDown(surface, pointer);
  const end = { ...pointer, clientX: pointer.clientX + 40, clientY: pointer.clientY + 30 };
  fireEvent.pointerMove(surface, end);
  fireEvent.keyDown(host, { key: "Escape" });
  fireEvent.pointerUp(surface, end);
  expect(screen.queryByTestId("canvas-point-surface")).toBeTruthy();
  expect(screen.queryByTestId("canvas-point")).toBeNull();
  fireEvent.keyDown(host, { key: "Escape" });
  expect(screen.queryByTestId("canvas-point-surface")).toBeNull();
  expect(draft()).toBe(message);
});

it.each(["delete", "resize", "lock"])("keeps the draft when a box is stale after %s", async change => {
  const f = await arm();
  dragBox(f, 40, 30);
  act(() => {
    if (change === "delete") remove(f.doc, [f.frameId], LOCAL);
    else if (change === "resize") resizeFrame(f.doc, f.frameId, { width: 900 }, LOCAL);
    else setLocked(f.doc, [f.layerId], true, LOCAL);
  });
  send();
  expect(screen.queryByTestId("agent-send-notice")?.textContent).toMatch(/box/i);
  expect(f.requests()).toHaveLength(0);
  expect(draft()).toBe(message);
});

it("hands a live box to two-finger pan without placing it", async () => {
  const { surface, pointer, host } = await arm();
  const first = { ...pointer, pointerType: "touch" };
  const moved = { ...first, clientX: first.clientX + 25 };
  const second = { ...moved, pointerId: 2, clientX: moved.clientX + 100 };
  fireEvent.pointerDown(surface, first);
  fireEvent.pointerMove(surface, moved);
  expect(el("canvas-point").textContent).toContain("25 × 1");
  fireEvent.pointerDown(surface, second);
  expect(screen.queryByTestId("canvas-point")).toBeNull();
  fireEvent.pointerMove(surface, { ...moved, clientY: moved.clientY + 40 });
  fireEvent.pointerMove(host, { ...second, clientY: second.clientY + 40 });
  fireEvent.pointerUp(host, second);
  fireEvent.pointerUp(surface, moved);
  expect(el("canvas-world").style.transform).toBe("translate(451px, 372px) scale(1)");
  expect(el("canvas-point-surface")).toBeTruthy();
  expect(screen.queryByTestId("agent-point-chip")).toBeNull();
});

it("keeps Space-drag pan while armed", async () => {
  const { host, surface, pointer } = await arm();
  fireEvent.keyDown(host, { key: " " });
  fireEvent.pointerDown(surface, pointer);
  fireEvent.pointerMove(host, { ...pointer, clientX: pointer.clientX + 60 });
  fireEvent.pointerUp(host, pointer);
  fireEvent.keyUp(host, { key: " " });
  expect(el("canvas-world").style.transform).toBe("translate(511px, 332px) scale(1)");
  expect(el("canvas-point-surface")).toBeTruthy();
  expect(screen.queryByTestId("canvas-point")).toBeNull();
});
