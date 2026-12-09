import { describe, expect, it } from "vitest";
import { DOCK_INITIAL, dockReducer, focusTarget, isOpen, type DockEvent, type DockState } from "@/agent-ui/dock/useDockState";

const run = (events: DockEvent[], from: DockState = DOCK_INITIAL) => events.reduce(dockReducer, from);
const at = (over: Partial<DockState>): DockState => ({ ...DOCK_INITIAL, ...over });

describe("dock state machine (dock.md §3, §6)", () => {
  it("S0 → S1 on open, by pointer or key", () => {
    expect(run([{ type: "open" }]).view).toBe("focus");
    expect(run([{ type: "open", via: "key" }])).toMatchObject({ view: "focus", via: "key" });
  });

  it("send goes to the thread (S3) and marks the run busy; the run end keeps the thread (S4)", () => {
    const s = run([{ type: "open" }, { type: "send" }]);
    expect(s).toMatchObject({ view: "thread", busy: true });
    expect(dockReducer(s, { type: "busy", busy: false })).toMatchObject({ view: "thread", busy: false });
  });

  it("Esc ladder: S5 → S1 → S0 when idle", () => {
    const s5 = run([{ type: "open" }, { type: "expand" }]);
    expect(s5.view).toBe("thread");
    const s1 = dockReducer(s5, { type: "esc" });
    expect(s1.view).toBe("focus");
    const s0 = dockReducer(s1, { type: "esc" });
    expect(s0.view).toBe("rest");
    expect(dockReducer(s0, { type: "esc" })).toBe(s0);
  });

  it("Esc during a run goes to the working capsule (S6) from S3 and from S1, and never stops the run", () => {
    const s3 = run([{ type: "open" }, { type: "send" }]);
    expect(dockReducer(s3, { type: "esc" })).toMatchObject({ view: "working", busy: true });
    const s1 = at({ view: "focus", busy: true });
    expect(dockReducer(s1, { type: "esc" })).toMatchObject({ view: "working", busy: true });
  });

  it("S6: the run end shows the done capsule, which times out to S0; Open shows the thread", () => {
    const s6 = at({ view: "working", busy: true });
    const done = dockReducer(s6, { type: "busy", busy: false });
    expect(done.view).toBe("done");
    expect(dockReducer(done, { type: "doneTimeout" }).view).toBe("rest");
    expect(dockReducer(s6, { type: "openThread" }).view).toBe("thread");
    expect(dockReducer(done, { type: "openThread" }).view).toBe("thread");
    expect(dockReducer(done, { type: "open" }).view).toBe("focus");
  });

  it("a run that starts while the dock is at rest shows the working capsule", () => {
    expect(dockReducer(DOCK_INITIAL, { type: "busy", busy: true })).toMatchObject({ view: "working", busy: true });
  });

  it("S7 pinned is a layout flag: Esc, outside clicks, open and close keep it; only Unpin leaves, to S5", () => {
    const s7 = run([{ type: "open" }, { type: "expand" }, { type: "pin" }]);
    expect(s7).toMatchObject({ pinned: true, view: "thread" });
    for (const e of [{ type: "esc" }, { type: "outside", draftEmpty: true }, { type: "open" }, { type: "close" }, { type: "collapse" }, { type: "stop" }] as DockEvent[])
      expect(dockReducer(s7, e), e.type).toBe(s7);
    const sending = dockReducer(s7, { type: "send" });
    expect(sending).toMatchObject({ pinned: true, busy: true, view: "thread" });
    expect(dockReducer(sending, { type: "busy", busy: false })).toMatchObject({ pinned: true, busy: false });
    expect(dockReducer(s7, { type: "unpin" })).toMatchObject({ pinned: false, view: "thread" });
  });

  it("Mod+. stop never unpins and never changes the view (the session ends the run)", () => {
    const s7 = at({ pinned: true, view: "thread", busy: true });
    expect(dockReducer(s7, { type: "stop" })).toBe(s7);
    const s3 = at({ view: "thread", busy: true });
    expect(dockReducer(s3, { type: "stop" })).toBe(s3);
  });

  it("an outside pointerdown: S1 empty → S0, S1 with a draft stays, S3 → S6", () => {
    expect(dockReducer(at({ view: "focus" }), { type: "outside", draftEmpty: true }).view).toBe("rest");
    expect(dockReducer(at({ view: "focus" }), { type: "outside", draftEmpty: false }).view).toBe("focus");
    expect(dockReducer(at({ view: "thread", busy: true }), { type: "outside", draftEmpty: true }).view).toBe("working");
  });

  it("collapse folds S5 into S1 (or S6 during a run)", () => {
    expect(dockReducer(at({ view: "thread" }), { type: "collapse" }).view).toBe("focus");
    expect(dockReducer(at({ view: "thread", busy: true }), { type: "collapse" }).view).toBe("working");
  });

  it("isOpen is true for S1, S5 and S7 only", () => {
    expect(["rest", "focus", "thread", "working", "done"].map((v) => isOpen(at({ view: v as DockState["view"] })))).toEqual([false, true, true, false, false]);
    expect(isOpen(at({ view: "rest", pinned: true }))).toBe(true);
  });
});

describe("focus after each transition (§12 item 9)", () => {
  const step = (s: DockState, e: DockEvent, hasOpen = true) => focusTarget(s, dockReducer(s, e), e, hasOpen);

  it("→ S6 focuses Open, or Stop when Open is absent", () => {
    expect(step(at({ view: "thread", busy: true }), { type: "esc" })).toBe("open");
    expect(step(at({ view: "thread", busy: true }), { type: "esc" }, false)).toBe("stop");
  });
  it("→ S0 focuses the capsule", () => {
    expect(step(at({ view: "focus" }), { type: "esc" })).toBe("capsule");
    expect(step(at({ view: "done" }), { type: "doneTimeout" })).toBe("capsule");
  });
  it("→ S5 from Open focuses the composer; → S1 focuses the composer", () => {
    expect(step(at({ view: "working", busy: true }), { type: "openThread" })).toBe("composer");
    expect(step(DOCK_INITIAL, { type: "open" })).toBe("composer");
    expect(step(at({ view: "thread" }), { type: "esc" })).toBe("composer");
  });
  it("→ done from S6 moves focus to View; Esc in a pinned column blurs; no-ops keep focus", () => {
    expect(step(at({ view: "working", busy: true }), { type: "busy", busy: false })).toBe("view");
    expect(step(at({ view: "thread", pinned: true }), { type: "esc" })).toBe("blur");
    expect(step(DOCK_INITIAL, { type: "esc" })).toBeNull();
  });
});
