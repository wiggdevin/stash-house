/** 3z W7: a motion frame whose make was deleted renders through the shared ensure helper and is relinked. */
import { LOCAL, createCanvasDoc, createFrame, getFrame } from "@stash/doc";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MotionApi, MotionRenderState } from "@/maker/motion/api";
import { MotionPanel } from "@/maker/motion/MotionPanel";
import { requestMotionRender } from "@/maker/motion/render-request";
import { makeActionsApi } from "@/maker/make-actions-api";
import { job } from "../clip/fixtures";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const STALE = "m_" + "d".repeat(32);
const FRESH = "m_" + "e".repeat(32);
const idle: MotionRenderState = { job: null, output: null, fingerprint: null };
const make = (id: string, makeType: string, frameId = "f") => ({ id, canvasId: "c", frameId, makeType, title: "Motion", status: "draft", itemId: null, rev: 0, outputs: [], madeFrom: [], spec: null, createdAt: "t", updatedAt: "t" });

it("ignores an initial idle GET that answers after the render starts", async () => {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0 }, LOCAL);
  let finishInitial!: (state: MotionRenderState) => void;
  let finishStart!: (state: MotionRenderState) => void;
  const initial = new Promise<MotionRenderState>((resolve) => { finishInitial = resolve; });
  const started = new Promise<MotionRenderState>((resolve) => { finishStart = resolve; });
  const api = {
    ensureMake: vi.fn(async () => make(FRESH, "motion", id)),
    renderState: vi.fn(async () => initial),
    startRender: vi.fn(async () => started),
    cancelRender: vi.fn(async () => idle),
    poster: vi.fn(),
  } as unknown as MotionApi;
  const panel = () => <MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} api={api} />;
  const view = render(panel());
  await act(async () => { requestMotionRender(id); });
  view.rerender(panel());
  expect(api.renderState).toHaveBeenCalledWith(FRESH);
  await act(async () => { finishStart({ ...idle, job: job("running", 0.3) }); });
  expect(screen.queryByRole("progressbar")).toBeTruthy();
  await act(async () => { finishInitial(idle); });
  expect(screen.queryByRole("progressbar")).toBeTruthy();
});

it("renders a frame whose make was deleted: the ensure helper makes a new one and the frame is relinked (3z W7)", async () => {
  const doc = createCanvasDoc();
  const id = createFrame(doc, { makeType: "motion", presetId: "motion-wide", x: 0, y: 0, makeId: STALE }, LOCAL);
  const api = {
    ensureMake: vi.fn(async () => make(FRESH, "motion")),
    renderState: vi.fn(async () => idle),
    startRender: vi.fn(async () => idle),
    cancelRender: vi.fn(async () => idle),
    poster: vi.fn(),
  } as unknown as MotionApi;
  render(<MotionPanel canvasId="c" doc={doc} frame={getFrame(doc, id)!} selectedNodeIds={[id]} api={api} />);
  await act(async () => void requestMotionRender(id));
  await waitFor(() => expect(api.startRender).toHaveBeenCalled());
  expect(api.startRender).toHaveBeenCalledWith(FRESH);
  expect(getFrame(doc, id)?.makeId).toBe(FRESH);
});

it("makeActionsApi.ensure does not reuse a linked make of another make type (3z W7)", async () => {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (!init?.method) return new Response(JSON.stringify({ make: make(STALE, "clip") }), { status: 200 });
    return new Response(JSON.stringify({ make: make(FRESH, "motion") }), { status: 201 });
  });
  vi.stubGlobal("fetch", fetch);
  const got = await makeActionsApi.ensure("c", { id: "f", makeType: "motion", name: "M", makeId: STALE });
  expect(got.id).toBe(FRESH);
});

it("makeActionsApi.ensure does not reuse a single-frame make of another frame of the same type (verify R9)", async () => {
  // A duplicated motion frame still names the original's make: the render must not go to the original frame.
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init?.method) return new Response(JSON.stringify({ make: make(STALE, "motion", "f_original") }), { status: 200 });
    return new Response(JSON.stringify({ make: make(FRESH, "motion", "f_copy") }), { status: 201 });
  });
  vi.stubGlobal("fetch", fetch);
  const got = await makeActionsApi.ensure("c", { id: "f_copy", makeType: "motion", name: "M", makeId: STALE });
  expect(got.id).toBe(FRESH);
  expect(fetch.mock.calls.at(-1)?.[1]?.body).toContain('"frameId":"f_copy"');
});

it("makeActionsApi.ensure still reuses a multi-frame make named by its shot 2 (verify R9)", async () => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
    if (!init?.method) return new Response(JSON.stringify({ make: make(STALE, "storyboard", "f_shot1") }), { status: 200 });
    throw new Error("must not create a make");
  });
  vi.stubGlobal("fetch", fetch);
  const got = await makeActionsApi.ensure("c", { id: "f_shot2", makeType: "storyboard", name: "Shot 2", makeId: STALE });
  expect(got.id).toBe(STALE);
});
