/** Clip panel state (Maker-E): autosave, conflicts, render and recipe use the saved rev, polling, undo. */
import { describe, expect, it } from "vitest";
import { ClipHttpError } from "@/maker/clip/client";
import { ClipController } from "@/maker/clip/controller";
import * as E from "@/maker/clip/timeline-edit";
import { MAKE_ID, fakeApi, job, manualTimers, state, timeline } from "./fixtures";

async function ready(initial = state(3, timeline(2))) {
  const api = fakeApi(initial);
  const timers = manualTimers();
  const c = new ClipController(MAKE_ID, api, timers);
  await c.load();
  return { c, api, timers };
}
const longer = (id = "s1", s = 3) => (t: Parameters<typeof E.updateSegment>[0] | null) => (t ? E.updateSegment(t, id, { durationS: s }) : null);

describe("ClipController", () => {
  it("saves once after a quiet spell with the last rev", async () => {
    const { c, api, timers } = await ready();
    c.edit(longer("s1", 3));
    c.edit(longer("s2", 3));
    expect(c.get().save).toBe("pending");
    expect(api.save).not.toHaveBeenCalled();
    await timers.run();
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.save.mock.calls[0]![1]).toBe(3);
    expect([c.get().save, c.get().rev]).toEqual(["saved", 4]);
  });

  it("stops autosave on a 409 and keeps the local edits until reload", async () => {
    const { c, api, timers } = await ready();
    api.save.mockRejectedValueOnce(new ClipHttpError(409, "The clip changed.", 9));
    c.edit(longer());
    await timers.run();
    expect(c.get().save).toBe("conflict");
    expect(c.edit(longer("s2"))).toBe(false);
    expect(c.timeline!.segments[0]!.durationS).toBe(3);
    await c.reload();
    expect(c.get().save).toBe("saved");
    expect(c.timeline!.segments[0]!.durationS).toBe(2);
  });

  it("flushes before a render and polls until the job ends", async () => {
    const { c, api, timers } = await ready();
    c.edit(longer());
    await c.render();
    expect(api.save).toHaveBeenCalledTimes(1);
    expect(api.startRender.mock.invocationCallOrder[0]).toBeGreaterThan(api.save.mock.invocationCallOrder[0]!);
    expect(c.get().job?.status).toBe("queued");
    await timers.run();
    expect(api.renderState).toHaveBeenCalledTimes(1);
    expect(c.get().job?.status).toBe("done");
    expect(timers.pending()).toBe(0);
  });

  it("renders the rev it just saved, and a stopped panel stops polling and does not retry forever", async () => {
    const { c, api, timers } = await ready();
    c.edit(longer());
    await c.render();
    expect(api.startRender.mock.calls[0]![1]).toBe(4);
    c.stop();
    expect(timers.pending()).toBe(0);
    api.renderState.mockRejectedValue(new Error("gone"));
    const again = await ready(state(1, timeline(2), job("running", 0.4)));
    again.api.renderState.mockRejectedValue(new Error("gone"));
    for (let i = 0; i < 60 && again.timers.pending(); i++) await again.timers.run();
    expect(again.api.renderState.mock.calls.length).toBeLessThan(40);
  });

  it("does not render when the save failed", async () => {
    const { c, api } = await ready();
    api.save.mockRejectedValueOnce(new ClipHttpError(500, "Disk full."));
    c.edit(longer());
    await c.render();
    expect(api.startRender).not.toHaveBeenCalled();
    expect(c.get().renderError).toMatch(/Save the clip/);
  });

  it("polls a job that was already running when the panel opened", async () => {
    const { c, api, timers } = await ready(state(1, timeline(2), job("running", 0.4)));
    expect(c.get().job?.status).toBe("running");
    api.renderState.mockResolvedValueOnce({ job: job("running", 0.7), output: null });
    await timers.run();
    expect(c.get().job?.progress).toBe(0.7);
    await timers.run();
    expect(c.get().job?.status).toBe("done");
    c.stop();
  });

  it("previews then applies a recipe on the saved rev, and undo takes it back", async () => {
    const { c, api } = await ready();
    c.edit(longer());
    await c.previewRecipe("u_recipe");
    expect(api.applyRecipe.mock.calls[0]![1]).toEqual({ itemId: "u_recipe", rev: 4, dryRun: true });
    expect(c.get().recipe.plan?.applied).toHaveLength(1);
    expect(c.timeline!.fps).toBe(30);
    await c.applyRecipe();
    expect(api.applyRecipe.mock.calls[1]![1]).toEqual({ itemId: "u_recipe", rev: 4, dryRun: false });
    expect([c.timeline!.fps, c.get().rev, c.get().recipe.itemId]).toEqual([24, 5, null]);
    c.undo();
    expect(c.timeline!.fps).toBe(30);
  });

  it("does not reopen a recipe preview after the user closes it while loading", async () => {
    const { c, api } = await ready();
    const preview = c.previewRecipe("u_recipe");
    await Promise.resolve(); // the dry-run request has started, but its response has not settled
    expect(api.applyRecipe).toHaveBeenCalled();
    c.closeRecipe();
    await preview;
    expect(c.get().recipe).toEqual({ itemId: null, plan: null, busy: false, error: null });
  });

  it("merges repeated edits of one control into one undo step, and never undoes to no timeline", async () => {
    const { c } = await ready(state(0, null));
    expect(c.edit(() => E.newTimeline({ width: 1920, height: 1080, background: null }, [{ itemId: "u_a" }]))).toBe(true);
    expect(c.canUndo).toBe(false);
    c.edit((t) => E.setClipSettings(t!, { background: "#111111" }), { merge: "bg" });
    c.edit((t) => E.setClipSettings(t!, { background: "#222222" }), { merge: "bg" });
    expect(c.get().history.past).toHaveLength(2);
    c.undo();
    expect(c.timeline!.background).toBe(E.CLIP_BACKGROUND);
    expect(c.canUndo).toBe(false);
    c.undo();
    expect(c.timeline).not.toBeNull();
  });

  it("shows a refused edit as a notice and changes nothing", async () => {
    const { c, api } = await ready(state(1, timeline(1)));
    expect(c.edit((t) => E.removeSegment(t!, "s1"))).toBe(false);
    expect(c.get().notice).toMatch(/at least one/);
    expect(api.save).not.toHaveBeenCalled();
  });

  it("marks a 501 as unavailable", async () => {
    const api = fakeApi(state(0, null));
    api.get.mockRejectedValueOnce(new ClipHttpError(501, "Not built."));
    const c = new ClipController(MAKE_ID, api, manualTimers());
    await c.load();
    expect([c.get().phase, c.get().unavailable]).toEqual(["error", true]);
  });
});
