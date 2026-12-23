import { LOCAL, addText, createCanvasDoc, createFrame, frameChildren, getFrame, setAnim } from "@stash/doc";
import { ChatEventSchema, cubicBezier, poseAt, presetSteps, type AnimStep } from "@stash/schema";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, encodeStateAsUpdate } from "yjs";
import { TurnView } from "@/agent-ui/ChatPanel";
import { __resetAgentStores, getSession, sendChat } from "@/agent-ui/store";
import { MakeActions } from "@/maker/MakeActions";
import { makeActionsApi } from "@/maker/make-actions-api";
import { MotionHttpError, type MotionApi, type MotionRenderState } from "@/maker/motion/api";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { MotionFullscreen } from "@/maker/motion/Fullscreen";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { motionPlayer } from "@/maker/motion/player";
import { requestMotionRender } from "@/maker/motion/render-request";
import { poseCss } from "@/maker/node-css";
import { Panel as MotionMakerPanel } from "@/maker/panels/motion";
import { CONV, json, mockFetch, ndjson } from "../../agent/ui/helpers";
import { job } from "../clip/fixtures";

const scope = { type: "canvas", canvasId: "stage" } as const;
const [MAKE, JOB, STALE, FRESH] = ["m_" + "a".repeat(32), "r_" + "b".repeat(32), "m_" + "d".repeat(32), "m_" + "e".repeat(32)];
const IDLE: MotionRenderState = { job: null, output: null, fingerprint: null };
const OUT = { kind: "mp4", media: { root: "store", path: `makes/${MAKE}/motion/film.mp4` }, url: `/media/store/makes/${MAKE}/motion/film.mp4`, width: 1920, height: 1080, bytes: 1000, rev: 1, createdAt: "t" } as const;
const event = { type: "tool_result", name: "render_motion", callId: "film", ok: true, summary: "MP4 ready", error: null, motionRender: { makeId: MAKE, jobId: JOB }, url: "https://example.invalid/wrong.mp4" };
const stream = (result = event) => ndjson([{ type: "start", conversationId: CONV, runId: "r_1", model: "claude-opus-5-6" }, result, { type: "done", conversationId: CONV, answer: "Ready" }].map((e) => JSON.stringify(e)).join("\n") + "\n");
const send = () => sendChat(scope, "Render", { surface: "canvas", selectedNodeIds: [], itemIds: [] });
const makeRow = (id: string, makeType: string, frameId = "f") => ({ id, canvasId: "c", frameId, makeType, title: "Motion", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });
const mockApi = (over: Partial<MotionApi> = {}): MotionApi => ({ ensureMake: vi.fn(async () => makeRow(MAKE, "motion") as never), renderState: vi.fn(async () => IDLE), startRender: vi.fn(async () => IDLE), cancelRender: vi.fn(async () => IDLE), poster: vi.fn(), ...over });

function mountText(steps?: AnimStep[], opts: { current?: boolean; canvasId?: string } = {}) {
  let doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", width: 1920, height: 1080, x: 0, y: 0, makeId: MAKE, background: "#0e0e0e" }, LOCAL);
  const text = addText(doc, { frameId: id, text: "Hello", width: 400, height: 80 }, LOCAL);
  if (steps) { setAnim(doc, text, steps, LOCAL); const saved = encodeStateAsUpdate(doc); doc.destroy(); doc = createCanvasDoc(); applyUpdate(doc, saved); }
  const fp = opts.current ? motionFingerprint(getFrame(doc, id)!, frameChildren(doc, id)) : null;
  const api = mockApi({ renderState: vi.fn().mockResolvedValue({ output: opts.current ? OUT : null, job: null, fingerprint: fp }) });
  render(<MotionPanel canvasId={opts.canvasId ?? "c"} doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[text]} api={api} />);
  return { doc, id, text, api, node: frameChildren(doc, id)[0]! };
}

afterEach(() => { cleanup(); motionPlayer().close(); __resetAgentStores(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("motion panel presets, steps, freshness, requests & frame switch", () => {
  it("reopens legacy slide as Custom, preserves hold-then-cut starts, outlines presets, and explains reduced motion", async () => {
    const original: AnimStep[] = [{ prop: "opacity", t: 0, dur: 0.5, from: 0, to: 1, ease: "easeOutExpo" }, { prop: "x", t: 0, dur: 0.65, from: -120, to: 0, ease: "easeOutExpo" }];
    const s1 = mountText(original);
    const preset = screen.getByRole("combobox", { name: `Preset for ${s1.node.name || "this layer"}` });
    expect(preset).toBe(screen.getByLabelText("Preset"));
    const sel = (key: string) => (screen.getByTestId(key) as HTMLSelectElement).selectedOptions[0]?.textContent;
    expect([sel(`motion-swap-${s1.text}`), sel(`motion-step-${s1.text}-1-ease`), s1.node.anim]).toEqual(["Custom", "Fast ease-out", original]);
    for (const fps of [24, 30]) for (let i = 0; i < fps; i++) { const t = Math.round((i / fps) * 1000) / 1000; expect(poseAt(s1.node.anim, t).x).toBe(-120 + 120 * cubicBezier(0.16, 1, 0.3, 1, t / 0.65)); }
    cleanup();

    const s2 = mountText(presetSteps("hold-then-cut"));
    const swap2 = () => screen.getByTestId(`motion-swap-${s2.text}`) as HTMLSelectElement;
    fireEvent.change(swap2(), { target: { value: "hold-then-cut" } }); fireEvent.change(swap2(), { target: { value: "hold-then-cut" } });
    expect([frameChildren(s2.doc, s2.id)[0]!.anim?.map((x) => x.t), swap2().selectedOptions[0]?.textContent]).toEqual([[0.4, 0.4], "Hold, then cut"]);
    cleanup();

    const s3 = mountText(presetSteps("fade-up").map((x) => ({ ...x, t: 0.2 })));
    const swap3 = () => screen.getByTestId(`motion-swap-${s3.text}`) as HTMLSelectElement;
    expect(swap3().selectedOptions[0]?.textContent).toBe("Fade up");
    fireEvent.change(swap3(), { target: { value: "hold-then-cut" } });
    expect(frameChildren(s3.doc, s3.id)[0]!.anim?.map((x) => x.t)).toEqual([0.6, 0.6]);
    fireEvent.change(swap3(), { target: { value: "fade-up" } });
    expect(frameChildren(s3.doc, s3.id)[0]!.anim?.map((x) => x.t)).toEqual([0.2, 0.2]);
    cleanup();

    mountText();
    expect(screen.getByTestId("motion-audition-target").textContent).toBe("Choose a preset to apply it to Hello.");
    const tile = screen.getByTestId("motion-preset-fade-up");
    expect([tile.querySelector("div[aria-hidden]")!.className, screen.queryByTestId("motion-preset-applied")]).toEqual([expect.stringMatching(/ring-1/), null]);
    fireEvent.click(tile);
    await waitFor(() => expect(tile.querySelector("[data-testid=motion-preset-applied]")?.textContent).toContain("Applied"));
    cleanup();

    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    mountText();
    const [note, play] = [screen.getByTestId("motion-reduced-note"), screen.getByTestId("motion-play") as HTMLButtonElement];
    expect([note.textContent, play.disabled, play.getAttribute("aria-describedby")]).toEqual(["Reduced motion is on. Drag the timeline to preview.", true, note.id]);
  });

  it.each([
    ["none", () => IDLE, "No render yet", true],
    ["stale", () => ({ job: null, output: OUT, fingerprint: "other" }), "Render is out of date", true],
    ["legacy", () => ({ job: null, output: OUT, fingerprint: null }), "Render is out of date", true],
    ["current", (fp: string) => ({ job: null, output: OUT, fingerprint: fp }), "Render is current", false],
  ])("freshness %s publishes badge and gates Save to Made", async (kind, build, badge, disabled) => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const frame = getFrame(doc, id)!;
    const st = build(motionFingerprint(frame, frameChildren(doc, id))) as unknown as MotionRenderState;
    render(<QueryClientProvider client={new QueryClient()}><MotionPanel canvasId="c" doc={doc} frame={frame} selectedNodeIds={[id]} api={mockApi({ renderState: vi.fn(async () => st) })} /><MakeActions canvasId="c" doc={doc} frame={frame} /></QueryClientProvider>);
    await waitFor(() => expect(screen.getByTestId("motion-render-freshness").textContent).toBe(badge));
    const save = screen.getByTestId("make-save") as HTMLButtonElement;
    await waitFor(() => expect(save.disabled).toBe(disabled));
    if (kind === "none") expect([screen.getByTestId("make-save-waits").textContent, save.getAttribute("aria-describedby")]).toEqual(["Render an MP4 before saving.", screen.getByTestId("make-save-waits").id]);
    if (kind === "stale") expect([screen.getByText("Previous render"), screen.getByTestId("motion-output-download").getAttribute("aria-label"), screen.getByTestId("make-render-first").textContent]).toEqual([expect.anything(), expect.stringContaining("Download previous MP4"), "Render again"]);
    if (kind === "current") expect([screen.queryByTestId("make-save-waits"), screen.getByText("Latest render")]).toEqual([null, expect.anything()]);
  });

  it("deduplicates double-click render, resets on frame switch, handles render-requests & stale make links", async () => {
    const doc = createCanvasDoc();
    const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: MAKE }, LOCAL);
    const running = { job: job("running", 0.2), output: null, fingerprint: null } as unknown as MotionRenderState;
    let answer!: (s: MotionRenderState) => void; let starts = 0;
    const api = mockApi({ renderState: vi.fn(async () => (starts ? running : IDLE)), startRender: vi.fn(() => (++starts === 1 ? new Promise<MotionRenderState>((r) => (answer = r)) : Promise.reject(new MotionHttpError(429, "running")))) });
    render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} api={api} />);
    const start = await screen.findByTestId("motion-render-start");
    fireEvent.click(start); fireEvent.click(start);
    await waitFor(() => expect(api.startRender).toHaveBeenCalled());
    await act(async () => answer(running));
    expect([await screen.findByRole("progressbar"), screen.queryByTestId("motion-render-error")]).toEqual([expect.anything(), null]);
    expect(api.startRender).toHaveBeenCalledTimes(1);
    cleanup();

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "boom" }, { status: 500 })));
    const [a, b] = [createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, name: "A" }, LOCAL), createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 4000, y: 0, name: "B" }, LOCAL)];
    const Panel = MotionMakerPanel!;
    const v1 = render(<Panel canvasId="c" doc={doc} frame={getFrame(doc, a)!} selectedNodeIds={[a]} />);
    fireEvent.click(await screen.findByTestId("motion-render-start"));
    await screen.findByTestId("motion-render-error");
    v1.rerender(<Panel canvasId="c" doc={doc} frame={getFrame(doc, b)!} selectedNodeIds={[b]} />);
    await screen.findByLabelText("Motion: B");
    expect([screen.queryByTestId("motion-render-error"), screen.queryByTestId("motion-status")]).toEqual([null, null]);
    cleanup();

    const id2 = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0 }, LOCAL);
    let finInit!: (s: MotionRenderState) => void; let finStart!: (s: MotionRenderState) => void;
    const api2 = mockApi({ ensureMake: vi.fn(async () => makeRow(FRESH, "motion", id2) as never), renderState: vi.fn(() => new Promise<MotionRenderState>((r) => (finInit = r))), startRender: vi.fn(() => new Promise<MotionRenderState>((r) => (finStart = r))) });
    const p2 = () => <MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id2)!} selectedNodeIds={[id2]} api={api2} />;
    const v2 = render(p2());
    expect(requestMotionRender("other")).toBe(false);
    let taken = false;
    await act(async () => { taken = requestMotionRender(id2); });
    v2.rerender(p2());
    expect([taken, getFrame(doc, id2)?.makeId]).toEqual([true, FRESH]);
    await act(async () => finStart({ ...IDLE, job: job("running", 0.3) }));
    await act(async () => finInit(IDLE));
    expect(screen.queryByRole("progressbar")).toBeTruthy();

    for (const c of [
      { stored: makeRow(STALE, "clip"), req: { id: "f", makeType: "motion", name: "M", makeId: STALE }, want: FRESH },
      { stored: makeRow(STALE, "motion", "f_orig"), req: { id: "f_copy", makeType: "motion", name: "M", makeId: STALE }, want: FRESH },
      { stored: makeRow(STALE, "storyboard", "f_shot1"), req: { id: "f_shot2", makeType: "storyboard", name: "Shot 2", makeId: STALE }, want: STALE },
    ] as const) {
      vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => (!init?.method ? Response.json({ make: c.stored }) : c.want === STALE ? (() => { throw new Error("nope"); })() : Response.json({ make: makeRow(FRESH, c.req.makeType, c.req.id) }, { status: 201 }))));
      expect((await makeActionsApi.ensure("c", c.req)).id).toBe(c.want);
    }
  });
});

describe("MotionFullscreen & chat playback", () => {
  it("wraps Tab, closes only on dialog fullscreen exit, and handles reduced motion fallback", async () => {
    render(<MotionFullscreen source={OUT} />);
    fireEvent.click(screen.getByRole("button", { name: "Play MP4 full screen" }));
    const el = screen.getByRole("dialog");
    const last = within(el).getByRole("button", { name: "Close preview" });
    last.focus(); fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(within(el).getByRole("radio", { name: "Fit" }));
    const fs = (node: Element | null) => { Object.defineProperty(document, "fullscreenElement", { configurable: true, value: node }); fireEvent(document, new Event("fullscreenchange")); };
    try { fs(el.querySelector("video")!); fs(null); expect(screen.queryByRole("dialog")).toBe(el); fs(el); fs(null); expect(screen.queryByRole("dialog")).toBeNull(); }
    finally { Reflect.deleteProperty(document, "fullscreenElement"); }
    cleanup();

    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const native = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(HTMLElement.prototype, "requestFullscreen", { configurable: true, value: native });
    try {
      mountText([{ prop: "x", from: 0, to: 500, t: 0, dur: 5, ease: "linear" }], { canvasId: scope.canvasId });
      fireEvent.click(screen.getByRole("button", { name: "Play motion full screen" }));
      await waitFor(() => expect(native).toHaveBeenCalledTimes(1));
      const d = within(screen.getByRole("dialog"));
      expect(d.getByRole<HTMLButtonElement>("button", { name: "Play" }).disabled).toBe(true);
      fireEvent.input(d.getByRole("slider"), { target: { value: "2.75" } });
      expect(d.getByText("2.75")).toBeTruthy();
      fireEvent.click(d.getByRole("button", { name: "Close preview" }));
      expect(motionPlayer().state).toBeNull();
    } finally { Reflect.deleteProperty(HTMLElement.prototype, "requestFullscreen"); }
  });

  it.each([[1440, 900, 772 / 1080], [2560, 1440, 1312 / 1080], [390, 844, 390 / 1920]])("plays outside canvas zoom at %i × %i with timed poses and focus return", (width, height, fit) => {
    vi.stubGlobal("innerWidth", width); vi.stubGlobal("innerHeight", height);
    const { node } = mountText([{ prop: "x", from: 0, to: 500, t: 0, dur: 5, ease: "linear" }], { canvasId: scope.canvasId });
    fireEvent.click(screen.getByTestId("motion-loop")); fireEvent.click(screen.getByTestId("motion-play"));
    const canvas = motionPlayer();
    const opener = screen.getByRole("button", { name: "Play motion full screen" });
    opener.focus(); fireEvent.click(opener);
    const d = within(screen.getByRole("dialog")); const stage = d.getByTestId("motion-stage");
    expect(parseFloat(stage.style.transform.slice("scale(".length))).toBeCloseTo(Math.min(1, fit), 5);
    fireEvent.click(d.getByText("Fit"));
    expect([parseFloat(stage.parentElement!.style.width), parseFloat(stage.parentElement!.style.height)]).toEqual([expect.closeTo(1920 * fit), expect.closeTo(1080 * fit)]);
    fireEvent.click(d.getByText("1:1"));
    expect([stage.style.transform, stage.style.width, stage.style.height]).toEqual(["scale(1)", "1920px", "1080px"]);
    const frozen = canvas.time;
    for (const t of [0.25, 1, 4.75]) {
      fireEvent.input(d.getByRole("slider"), { target: { value: String(t) } });
      const [exp, actStyle] = [Object.assign(document.createElement("div").style, poseCss(node, t)), (stage.firstElementChild as HTMLElement).style];
      for (const k of ["translate", "scale", "rotate", "opacity"] as const) expect(actStyle[k]).toBe(exp[k]);
      expect(canvas.time).toBe(frozen);
    }
    fireEvent.click(d.getByRole("button", { name: "Replay" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect([screen.queryByRole("dialog"), document.activeElement, canvas.state]).toEqual([null, opener, expect.objectContaining({ playing: true, loop: true })]);
  });

  it("refreshes panel for matching chat renders and plays tool result by stored ids", async () => {
    const p1 = mountText(undefined, { current: true, canvasId: scope.canvasId });
    await screen.findByText("Render is current");
    let finish!: () => void;
    (p1.api.renderState as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise((r) => (finish = () => r({ output: OUT, job: null, fingerprint: null }))));
    mockFetch({ "POST /api/agent/chat": () => stream() });
    await act(async () => { await send(); });
    expect(screen.queryByText("Render is current")).toBeTruthy();
    await act(async () => finish());
    expect(screen.getByText("Render is out of date")).toBeTruthy();
    cleanup(); __resetAgentStores();

    const p2 = mountText(undefined, { canvasId: scope.canvasId });
    await screen.findByText("No render yet");
    (p2.api.renderState as ReturnType<typeof vi.fn>).mockResolvedValue({ output: OUT, job: null, fingerprint: null });
    let next = { ...event, motionRender: { makeId: "m_" + "c".repeat(32), jobId: JOB } };
    const path = `/api/makes/${MAKE}/motion/render`; let available = true;
    const f = mockFetch({ "POST /api/agent/chat": () => stream(next), [`GET ${path}`]: () => (available ? json({ output: OUT }) : json({}, 404)) });
    await act(async () => { await send(); }); expect(p2.api.renderState).toHaveBeenCalledTimes(1);
    next = event;
    await act(async () => { await send(); }); expect(p2.api.renderState).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Play MP4 full screen" }));
    expect(screen.getByRole("dialog").querySelector("video")?.getAttribute("src")).toBe(OUT.url);
    cleanup();

    render(<TurnView turn={getSession(scope).turns.at(-1)!} canvasId={scope.canvasId} />);
    const play = screen.getByRole("button", { name: "Play" });
    fireEvent.click(play);
    await waitFor(() => expect(screen.getByRole("dialog").querySelector("video")?.getAttribute("src")).toBe(OUT.url));
    expect(Object.fromEntries(new URL(f.find("GET", path)[0]!.url, "https://example.invalid").searchParams)).toEqual({ canvasId: scope.canvasId, jobId: JOB });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    available = false; fireEvent.click(play);
    expect(await screen.findByText(/unavailable/i)).toBeTruthy();
    expect([screen.getByRole("dialog").querySelector("video"), ChatEventSchema.safeParse({ ...event, motionRender: { makeId: MAKE, jobId: "invalid" } }).success]).toEqual([null, false]);
  });
});
