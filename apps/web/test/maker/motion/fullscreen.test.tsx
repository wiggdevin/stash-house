import { addText, createCanvasDoc, createFrame, frameChildren, getFrame, LOCAL, setAnim } from "@stash/doc";
import { ChatEventSchema } from "@stash/schema";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TurnView } from "@/agent-ui/ChatPanel";
import { __resetAgentStores, getSession, sendChat } from "@/agent-ui/store";
import { poseCss } from "@/maker/node-css";
import { MotionFullscreen } from "@/maker/motion/Fullscreen";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { motionPlayer } from "@/maker/motion/player";
import { CONV, json, mockFetch, ndjson } from "../../agent/ui/helpers";

const scope = { type: "canvas", canvasId: "stage" } as const;
const makeId = "m_" + "a".repeat(32);
const jobId = "r_" + "b".repeat(32);
const output = { kind: "mp4", media: { root: "store", path: "makes/" + makeId + "/motion/film.mp4" }, url: "/media/store/makes/" + makeId + "/motion/film.mp4", width: 1920, height: 1080, bytes: 1000, rev: 1, createdAt: "t" };
const event = { type: "tool_result", name: "render_motion", callId: "film", ok: true, summary: "MP4 ready", error: null, motionRender: { makeId, jobId }, url: "https://example.invalid/wrong.mp4" };
const stream = (result = event) => ndjson([
  { type: "start", conversationId: CONV, runId: "r_1", model: "claude-opus-5-5" },
  result, { type: "done", conversationId: CONV, answer: "Ready" },
].map(e => JSON.stringify(e)).join("\n") + "\n");
const send = () => sendChat(scope, "Render", { surface: "canvas", selectedNodeIds: [], itemIds: [] });

afterEach(() => {
  cleanup();
  motionPlayer().close();
  __resetAgentStores();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function panel(current = false) {
  const doc = createCanvasDoc();
  const frameId = createFrame(doc, { makeType: "motion", width: 1920, height: 1080, x: 0, y: 0, makeId }, LOCAL);
  const id = addText(doc, { frameId, text: "Loop", width: 100, height: 80 }, LOCAL);
  setAnim(doc, id, [{ prop: "x", from: 0, to: 500, t: 0, dur: 5, ease: "linear" }], LOCAL);
  const fingerprint = current ? motionFingerprint(getFrame(doc, frameId)!, frameChildren(doc, frameId)) : null;
  const renderState = vi.fn().mockResolvedValue({ output: current ? output : null, job: null, fingerprint });
  render(<MotionPanel canvasId={scope.canvasId} doc={doc} frame={getFrame(doc, frameId)!} selectedNodeIds={[frameId]}
    api={{ renderState, startRender: vi.fn(), ensureMake: vi.fn(), cancelRender: vi.fn(), poster: vi.fn() }} />);
  return { renderState, node: frameChildren(doc, frameId)[0]! };
}

it("wraps Tab from Close preview to Fit in the fallback MP4 dialog", () => {
  render(<MotionFullscreen source={output} />);
  fireEvent.click(screen.getByRole("button", { name: "Play MP4 full screen" }));
  const dialog = within(screen.getByRole("dialog"));
  const last = dialog.getByRole("button", { name: "Close preview" });
  last.focus();
  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(dialog.getByRole("radio", { name: "Fit" }));
});

it("keeps the fallback dialog on video fullscreen exit but closes on dialog fullscreen exit", () => {
  render(<MotionFullscreen source={output} />);
  fireEvent.click(screen.getByRole("button", { name: "Play MP4 full screen" }));
  const dialog = screen.getByRole("dialog");
  function fullscreen(element: Element | null) {
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: element });
    fireEvent(document, new Event("fullscreenchange"));
  }
  try {
    fullscreen(dialog.querySelector("video")!);
    fullscreen(null);
    expect(screen.queryByRole("dialog")).toBe(dialog);
    fullscreen(dialog);
    fullscreen(null);
    expect(screen.queryByRole("dialog")).toBeNull();
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
  }
});

it("keeps Render is current visible while refreshing a matching chat render", async () => {
  const { renderState } = panel(true);
  await screen.findByText("Render is current");
  let finish!: () => void;
  renderState.mockReturnValueOnce(new Promise(resolve => {
    finish = () => resolve({ output, job: null, fingerprint: null });
  }));
  mockFetch({ "POST /api/agent/chat": () => stream() });
  await act(async () => { await send(); });
  expect(renderState).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Render is current")).toBeTruthy();
  await act(async () => finish());
  expect(screen.getByText("Render is out of date")).toBeTruthy();
});

it.each([[1440, 900, 772 / 1080], [2560, 1440, 1312 / 1080], [390, 844, 390 / 1920]])("plays outside canvas zoom at %i × %i, with its own timed poses and focus return", async (width, height, fit) => {
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("innerHeight", height);
  const { node } = panel();
  fireEvent.click(screen.getByTestId("motion-loop"));
  fireEvent.click(screen.getByTestId("motion-play"));
  const canvas = motionPlayer();
  expect(canvas.state?.playing).toBe(true);
  const opener = screen.getByRole("button", { name: "Play motion full screen" });
  opener.focus();
  fireEvent.click(opener);
  const dialog = within(screen.getByRole("dialog"));
  expect(canvas.state).toMatchObject({ playing: false, loop: true });
  const stage = dialog.getByTestId("motion-stage");
  expect(parseFloat(stage.style.transform.slice("scale(".length))).toBeCloseTo(Math.min(1, fit), 5);
  fireEvent.click(dialog.getByText("Fit"));
  expect(parseFloat(stage.parentElement!.style.width)).toBeCloseTo(1920 * fit);
  expect(parseFloat(stage.parentElement!.style.height)).toBeCloseTo(1080 * fit);
  fireEvent.click(dialog.getByText("1:1"));
  expect(stage.style.transform).toBe("scale(1)");
  expect([stage.style.width, stage.style.height]).toEqual(["1920px", "1080px"]);
  expect(dialog.getByRole("button", { name: "Pause" })).toBeTruthy();
  const frozen = canvas.time;
  for (const t of [0.25, 1, 4.75]) {
    fireEvent.input(dialog.getByRole("slider"), { target: { value: String(t) } });
    const expected = Object.assign(document.createElement("div").style, poseCss(node, t));
    const actual = (stage.firstElementChild as HTMLElement).style;
    for (const key of ["translate", "scale", "rotate", "opacity"] as const) expect(actual[key]).toBe(expected[key]);
    expect(canvas.time).toBe(frozen);
  }
  fireEvent.click(dialog.getByRole("button", { name: "Replay" }));
  expect(dialog.getByRole("button", { name: "Pause" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(opener);
  expect(canvas.state).toMatchObject({ playing: true, loop: true });
});

it("keeps reduced motion paused and scrubbable when native fullscreen is denied", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const native = vi.fn().mockRejectedValue(new Error("denied"));
  Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: native });
  try {
    panel();
    fireEvent.click(screen.getByRole("button", { name: "Play motion full screen" }));
    await waitFor(() => expect(native).toHaveBeenCalledTimes(1));
    const dialog = within(screen.getByRole("dialog"));
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled).toBe(true);
    fireEvent.input(dialog.getByRole("slider"), { target: { value: "2.75" } });
    expect(dialog.getByText("2.75")).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Close preview" }));
    expect(motionPlayer().state).toBeNull();
  } finally {
    Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen");
  }
});

it("refreshes an idle panel only for its own chat render and opens its MP4", async () => {
  const { renderState } = panel();
  await screen.findByText("No render yet");
  renderState.mockResolvedValue({ output, job: null, fingerprint: null });
  let next = { ...event, motionRender: { makeId: "m_" + "c".repeat(32), jobId } };
  mockFetch({ "POST /api/agent/chat": () => stream(next) });
  await act(async () => { await send(); });
  expect(renderState).toHaveBeenCalledTimes(1);
  next = event;
  await act(async () => { await send(); });
  expect(renderState).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Play MP4 full screen" }));
  expect(screen.getByRole("dialog").querySelector("video")?.getAttribute("src")).toBe(output.url);
});

it("plays the tool result by its stored ids, never a supplied URL, and handles an unavailable film", async () => {
  const path = `/api/makes/${makeId}/motion/render`;
  let available = true;
  const f = mockFetch({
    "POST /api/agent/chat": () => stream(),
    [`GET ${path}`]: () => available ? json({ output }) : json({}, 404),
  });
  await send();
  const turn = getSession(scope).turns.at(-1)!;
  render(<TurnView turn={turn} canvasId={scope.canvasId} />);
  const play = screen.getByRole("button", { name: "Play" });
  fireEvent.click(play);
  await waitFor(() => expect(screen.getByRole("dialog").querySelector("video")?.getAttribute("src")).toBe(output.url));
  const query = new URL(f.find("GET", path)[0]!.url, "https://example.invalid").searchParams;
  expect(Object.fromEntries(query)).toEqual({ canvasId: scope.canvasId, jobId });
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  available = false;
  fireEvent.click(play);
  expect(await screen.findByText(/unavailable/i)).toBeTruthy();
  expect(screen.getByRole("dialog").querySelector("video")).toBeNull();
  expect(ChatEventSchema.safeParse({ ...event, motionRender: { makeId, jobId: "invalid" } }).success).toBe(false);
});
