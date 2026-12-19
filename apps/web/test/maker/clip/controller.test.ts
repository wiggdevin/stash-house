import type { ClipTimeline } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { ClipHttpError } from "@/maker/clip/client";
import { ClipController } from "@/maker/clip/controller";
import { canRedo, canUndo, HISTORY_MAX, historyOf, push, redo, undo } from "@/maker/clip/history";
import * as E from "@/maker/clip/timeline-edit";
import { MAKE_ID, fakeApi, job, manualTimers, state, timeline } from "./fixtures";

async function ready(initial = state(3, timeline(2))) {
  const api = fakeApi(initial); const timers = manualTimers();
  const c = new ClipController(MAKE_ID, api, timers);
  await c.load(); return { c, api, timers };
}
const longer = (id = "s1", s = 3) => (t: ClipTimeline | null) => (t ? E.updateSegment(t, id, { durationS: s }) : null);

describe("clip history & ClipController", () => {
  it("manages undo/redo history, autosave, 409 conflicts, merge edits, notices & 501", async () => {
    let h = undo(push(push(historyOf(0), 1), 2));
    expect([h.present, canUndo(h), canRedo(h), redo(h).present]).toEqual([1, true, true, 2]);
    h = push(h, 5); expect([h.present, canRedo(h), undo(historyOf(0))]).toEqual([5, false, historyOf(0)]);
    let full = historyOf(0);
    for (let i = 1; i <= HISTORY_MAX + 20; i++) full = push(full, i);
    expect([full.past.length, push(full, full.present)]).toEqual([HISTORY_MAX, full]);

    const { c, api, timers } = await ready();
    c.edit(longer("s1", 3)); c.edit(longer("s2", 3));
    expect([c.get().save, api.save.mock.calls.length]).toEqual(["pending", 0]);
    await timers.run();
    expect([api.save.mock.calls.length, api.save.mock.calls[0]![1], c.get().save, c.get().rev]).toEqual([1, 3, "saved", 4]);

    api.save.mockRejectedValueOnce(new ClipHttpError(409, "The clip changed.", 9));
    c.edit(longer("s1", 4)); await timers.run();
    expect([c.get().save, c.edit(longer("s2", 4)), c.timeline!.segments[0]!.durationS]).toEqual(["conflict", false, 4]);
    await c.reload(); expect([c.get().save, c.timeline!.segments[0]!.durationS]).toEqual(["saved", 2]);

    const fresh = await ready(state(0, null));
    expect([fresh.c.edit(() => E.newTimeline({ width: 1920, height: 1080, background: null }, [{ itemId: "u_a" }])), fresh.c.canUndo]).toEqual([true, false]);
    fresh.c.edit((t) => E.setClipSettings(t!, { background: "#111111" }), { merge: "bg" });
    fresh.c.edit((t) => E.setClipSettings(t!, { background: "#222222" }), { merge: "bg" });
    expect(fresh.c.get().history.past).toHaveLength(2);
    fresh.c.undo(); expect([fresh.c.timeline!.background, fresh.c.canUndo]).toEqual([E.CLIP_BACKGROUND, false]);
    fresh.c.undo(); expect(fresh.c.timeline).not.toBeNull();

    const one = await ready(state(1, timeline(1)));
    expect([one.c.edit((t) => E.removeSegment(t!, "s1")), one.c.get().notice, one.api.save.mock.calls.length]).toEqual([false, expect.stringMatching(/at least one/), 0]);

    const uApi = fakeApi(state(0, null)); uApi.get.mockRejectedValueOnce(new ClipHttpError(501, "Not built."));
    const uc = new ClipController(MAKE_ID, uApi, manualTimers()); await uc.load();
    expect([uc.get().phase, uc.get().unavailable]).toEqual(["error", true]);
  });

  it("flushes before render, deduplicates double-click, polls jobs, caps retries, and handles recipes", async () => {
    const { c, api, timers } = await ready(); c.edit(longer());
    api.startRender.mockResolvedValueOnce({ job: job("queued"), output: null }).mockRejectedValueOnce(new ClipHttpError(429, "running"));
    await Promise.all([c.render(), c.render()]);
    expect([api.save.mock.calls.length, api.startRender.mock.calls.length, api.startRender.mock.calls[0]![1], c.get().job?.status, c.get().renderError]).toEqual([1, 1, 4, "queued", null]);
    expect(api.startRender.mock.invocationCallOrder[0]).toBeGreaterThan(api.save.mock.invocationCallOrder[0]!);
    await timers.run(); expect([c.get().job?.status, timers.pending()]).toEqual(["done", 0]);

    api.save.mockRejectedValueOnce(new ClipHttpError(500, "Disk full."));
    c.edit(longer("s1", 4)); await c.render();
    expect([api.startRender.mock.calls.length, c.get().renderError]).toEqual([1, expect.stringMatching(/Save the clip/)]);

    const ex = await ready(state(1, timeline(2), job("running", 0.4)));
    ex.api.renderState.mockResolvedValueOnce({ job: job("running", 0.7), output: null });
    await ex.timers.run(); expect(ex.c.get().job?.progress).toBe(0.7);
    await ex.timers.run(); expect(ex.c.get().job?.status).toBe("done"); ex.c.stop();

    const fail = await ready(state(1, timeline(2), job("running", 0.4)));
    fail.api.renderState.mockRejectedValue(new Error("gone"));
    for (let i = 0; i < 60 && fail.timers.pending(); i++) await fail.timers.run();
    expect(fail.api.renderState.mock.calls.length).toBeLessThan(40);

    const r1 = await ready(); r1.c.edit(longer()); await r1.c.previewRecipe("u_recipe");
    expect([r1.api.applyRecipe.mock.calls[0]![1], r1.c.get().recipe.plan?.applied.length, r1.c.timeline!.fps]).toEqual([{ itemId: "u_recipe", rev: 4, dryRun: true }, 1, 30]);
    await r1.c.applyRecipe();
    expect([r1.api.applyRecipe.mock.calls[1]![1], r1.c.timeline!.fps, r1.c.get().rev, r1.c.get().recipe.itemId]).toEqual([{ itemId: "u_recipe", rev: 4, dryRun: false }, 24, 5, null]);
    r1.c.undo(); expect(r1.c.timeline!.fps).toBe(30);

    const r2 = await ready(); const prev = r2.c.previewRecipe("u_recipe");
    await Promise.resolve(); r2.c.closeRecipe(); await prev;
    expect(r2.c.get().recipe).toEqual({ itemId: null, plan: null, busy: false, error: null });

    const r3 = await ready(); let release!: () => void; const base = r3.api.save.getMockImplementation()!;
    r3.api.save.mockImplementationOnce(async (id, rev, t) => { await new Promise<void>((r) => (release = r)); return base(id, rev, t); });
    await r3.c.previewRecipe("u_recipe"); r3.c.edit(longer("s1", 3));
    const applying = r3.c.applyRecipe(); r3.c.edit((t) => E.updateSegment(t!, "s1", { fit: "contain" }));
    release(); await applying;
    expect([r3.api.save.mock.calls.length, r3.api.save.mock.calls[1]![2].segments[0]!.fit, r3.api.applyRecipe.mock.calls.at(-1)![1]]).toEqual([2, "contain", { itemId: "u_recipe", rev: 5, dryRun: false }]);

    const r4 = await ready(); await r4.c.previewRecipe("u_recipe");
    const base4 = r4.api.save.getMockImplementation()!; let n = 0;
    r4.api.save.mockImplementation(async (id, rev, t) => { r4.c.edit((cur) => E.updateSegment(cur!, "s2", { durationS: 2 + ++n / 10 })); return base4(id, rev, t); });
    r4.c.edit(longer("s1", 3)); await r4.c.applyRecipe();
    expect([r4.api.save.mock.calls.length, r4.api.applyRecipe.mock.calls.filter((x) => !x[1].dryRun).length, r4.c.get().recipe.error]).toEqual([3, 0, "Save the clip first."]);
    r4.c.stop();
  });
});
