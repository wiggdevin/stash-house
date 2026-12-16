/** Clip panel state, audit wave 3 (2026-12-15): a double click on Render, and an edit made while a recipe's save runs. */
import type { ClipTimeline } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { ClipHttpError } from "@/maker/clip/client";
import { ClipController } from "@/maker/clip/controller";
import * as E from "@/maker/clip/timeline-edit";
import { MAKE_ID, fakeApi, job, manualTimers, state, timeline } from "./fixtures";

async function ready() {
  const api = fakeApi(state(3, timeline(2)));
  const timers = manualTimers();
  const c = new ClipController(MAKE_ID, api, timers);
  await c.load();
  return { c, api, timers };
}

describe("ClipController (audit wave 3)", () => {
  it("a double click on Render MP4 starts one render and shows no 429 (neon-maker-media-r1-5)", async () => {
    const { c, api } = await ready();
    api.startRender.mockResolvedValueOnce({ job: job("queued"), output: null });
    api.startRender.mockRejectedValueOnce(new ClipHttpError(429, "a clip is already rendering"));
    await Promise.all([c.render(), c.render()]);
    expect(api.startRender).toHaveBeenCalledTimes(1);
    expect(c.get().renderError).toBeNull();
    expect(c.get().job?.status).toBe("queued");
    c.stop();
  });

  it("saves an edit made during the recipe's pre-apply save before the recipe runs (astra-maker-media-r1-0)", async () => {
    const { c, api } = await ready();
    let release: (() => void) | null = null;
    const base = api.save.getMockImplementation()!;
    // The apply's save waits until the test lets it go; later saves answer at once.
    api.save.mockImplementationOnce(async (id: string, rev: number, t: ClipTimeline) => {
      await new Promise<void>((r) => (release = r));
      return base(id, rev, t);
    });
    await c.previewRecipe("u_recipe");
    c.edit((t) => E.updateSegment(t!, "s1", { durationS: 3 }));
    const applying = c.applyRecipe();
    expect(api.save).toHaveBeenCalledTimes(1);
    // While the apply's save runs, the user changes the fit.
    c.edit((t) => E.updateSegment(t!, "s1", { fit: "contain" }));
    release!();
    await applying;
    // The fit edit reached the server before the recipe ran on the stored clip, at the rev that save returned.
    expect(api.save).toHaveBeenCalledTimes(2);
    expect(api.save.mock.calls[1]![2].segments[0]!.fit).toBe("contain");
    expect(api.applyRecipe.mock.calls.at(-1)![1]).toEqual({ itemId: "u_recipe", rev: 5, dryRun: false });
    expect(c.get().save).not.toBe("conflict");
  });

  it("refuses with 'Save the clip first.' after three saves when edits keep arriving during each one (review round 1)", async () => {
    const { c, api } = await ready();
    await c.previewRecipe("u_recipe");
    const base = api.save.getMockImplementation()!;
    // Every save sees a new edit arrive while it runs, so the clip is never fully saved.
    let n = 0;
    api.save.mockImplementation(async (id: string, rev: number, t: ClipTimeline) => {
      c.edit((cur) => E.updateSegment(cur!, "s2", { durationS: 2 + ++n / 10 }));
      return base(id, rev, t);
    });
    c.edit((t) => E.updateSegment(t!, "s1", { durationS: 3 }));
    await c.applyRecipe();
    expect(api.save).toHaveBeenCalledTimes(3);
    expect(api.applyRecipe.mock.calls.filter((call) => !call[1].dryRun)).toHaveLength(0);
    expect(c.get().recipe).toMatchObject({ busy: false, error: "Save the clip first." });
    c.stop();
  });
});
