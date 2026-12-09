/** Clip panel test fixtures: a valid timeline, a clip state response and a fake api that records calls. */
import type { ApplyRecipeResponse, ClipStateResponse, ClipTimeline, RenderJob, RenderStateResponse } from "@stash/schema";
import { vi } from "vitest";
import type { ClipApi } from "@/maker/clip/client";

export const MAKE_ID = "m_00000000000000000000000000000c1a";

export const timeline = (n = 2): ClipTimeline => ({
  width: 1920,
  height: 1080,
  fps: 30,
  background: "#0e0e0e",
  segments: Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, itemId: `u_${String(i + 1).padStart(32, "0")}`, part: null, inS: 0, durationS: 2, fit: "cover" as const, transition: i ? ("fade" as const) : ("cut" as const), muted: true })),
  overlays: [],
});

export const state = (rev: number, t: ClipTimeline | null, job: RenderJob | null = null): ClipStateResponse => ({
  make: { id: MAKE_ID, title: "Spring clip", rev, canvasId: "c1", frameId: "f1", makeType: "clip" },
  timeline: t,
  sources: {},
  problems: [],
  job,
  output: null,
});

export const job = (status: RenderJob["status"], progress = 0): RenderJob => ({
  id: "r_00000000000000000000000000000001",
  makeId: MAKE_ID,
  status,
  progress,
  error: null,
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
});

/** A fake api: GET answers `initial`, PUT bumps the rev by one. Override any method with vi.fn. */
export function fakeApi(initial: ClipStateResponse) {
  let rev = initial.make.rev;
  const api = {
    get: vi.fn(async () => ({ ...initial, make: { ...initial.make, rev } })),
    save: vi.fn(async (_id: string, _rev: number, t: ClipTimeline) => {
      rev += 1;
      return { ...initial, timeline: t, make: { ...initial.make, rev } };
    }),
    startRender: vi.fn(async (_makeId?: string, _expectRev?: number): Promise<RenderStateResponse> => ({ job: job("queued"), output: null })),
    renderState: vi.fn(async (): Promise<RenderStateResponse> => ({ job: job("done", 1), output: null })),
    cancelRender: vi.fn(async (): Promise<RenderStateResponse> => ({ job: job("failed"), output: null })),
    applyRecipe: vi.fn(
      async (_id: string, input: { itemId: string; rev: number; dryRun: boolean }): Promise<ApplyRecipeResponse> => ({
        rev: input.dryRun ? input.rev : input.rev + 1,
        timeline: { ...timeline(2), fps: 24 },
        dryRun: input.dryRun,
        applied: [{ step: 1, op: { op: "set_fps", fps: 24 } }],
        skipped: [{ step: 2, reason: "no structured settings" }],
      }),
    ),
    createMake: vi.fn(),
  } satisfies ClipApi;
  return api;
}

/** Manual timers: run() fires everything due, in order. */
export function manualTimers() {
  let seq = 0;
  const due = new Map<number, () => void>();
  return {
    set: (fn: () => void) => {
      due.set(++seq, fn);
      return seq;
    },
    clear: (h: unknown) => void due.delete(h as number),
    pending: () => due.size,
    async run() {
      const fns = [...due.values()];
      due.clear();
      for (const f of fns) await f();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}
