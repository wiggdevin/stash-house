// @vitest-environment node
/**
 * Integrator W3 c and j: on a canvas, "show the flow map" is a FlowMap turn (app v1) and "audition motion presets" a
 * MotionAudition turn (motion v1). Both may only read the canvas; making screens or animating never selects them.
 */
import { describe, expect, it } from "vitest";
import type { ChatEvent, ChatRequest } from "@stash/schema";
import { panelKind, panelRules, panelSummary, PanelStream, panelTools } from "@/agent-server/genui";

const at = (message: string, type: "canvas" | "library" = "canvas"): ChatRequest =>
  (type === "canvas"
    ? { scope: { type: "canvas", canvasId: "cw3" }, message, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } }
    : { scope: { type: "library" }, message, context: { surface: "library", selectedNodeIds: [], itemIds: [] } }) as ChatRequest;

describe("panelKind W3", () => {
  it.each([
    ["show the flow map", "FlowMap"],
    ["Please show me the checkout flow map", "FlowMap"],
    ["audition motion presets for the teaser", "MotionAudition"],
    ["Can you suggest motion presets", "MotionAudition"],
    ["make app screens for a checkout flow", null],
    ["make 3 iphone screens and link them", null],
    ["animate the headline with a fade up", null],
    ["make a motion frame with a fade-up headline", null],
    ["explain the flow map", null],
  ])("%s → %s", (message, kind) => expect(panelKind(at(message))).toBe(kind));

  it("only on a canvas", () => {
    expect(panelKind(at("show the flow map", "library"))).toBeNull();
    expect(panelKind(at("audition motion presets", "library"))).toBeNull();
  });

  it("a frame panel turn may only call get_canvas and is told the exact call", () => {
    expect(panelTools("FlowMap")).toEqual(["get_canvas"]);
    expect(panelTools("MotionAudition")).toEqual(["get_canvas"]);
    const flow = panelRules(at("show the flow map"));
    expect(flow[0]).toContain("for the app v1 library");
    expect(flow[0]).toContain("get_canvas");
    expect(flow[1]).toContain('root = FlowMap("Short flow name", ["frameId", ...])');
    const motion = panelRules(at("audition motion presets"));
    expect(motion[0]).toContain("for the motion v1 library");
    expect(motion[1]).toContain('root = MotionAudition("frameId")');
  });

  it("publishes under its own library after the get_canvas call, and refuses another root", () => {
    const out: Extract<ChatEvent, { type: "panel" }>[] = [];
    const errors: string[] = [];
    const s = new PanelStream("MotionAudition", (e, final) => final && out.push(e), (_c, m) => errors.push(m));
    s.delta("Let me look.");
    s.toolCall();
    s.finish('root = MotionAudition("f1")');
    expect(out).toEqual([{ type: "panel", libraryId: "motion", version: 1, source: 'root = MotionAudition("f1")' }]);
    const bad = new PanelStream("FlowMap", () => {}, (_c, m) => errors.push(m));
    bad.finish('root = Palette("A", ["#000000"])');
    expect(errors).toEqual(["The agent returned a different panel than requested."]);
  });

  it("summarises a flow map by its title and screen count, without ids", () => {
    expect(panelSummary({ libraryId: "app", version: 1, source: 'root = FlowMap("Checkout", ["a","b","c"])' })).toBe('Panel FlowMap "Checkout": 3 screens');
    expect(panelSummary({ libraryId: "motion", version: 1, source: 'root = MotionAudition("f1")' })).toBe("Panel MotionAudition");
  });
});

describe("panelKind W3 storyboard (h)", () => {
  it.each([
    ["show the storyboard strip", "StoryboardStrip"],
    ["Please propose a beat sheet for a 20 second teaser", "BeatSheet"],
    ["check the shot coverage", "CoverageFlags"],
    ["pick a still for shot 2", "ShotStillPicker"],
    // The chat block's rebuild requests select their own kind again.
    ["Show the storyboard strip again", "StoryboardStrip"],
    ["Propose the beat sheet again", "BeatSheet"],
    ["Check the shot coverage again", "CoverageFlags"],
    ["Pick a still for the shot again", "ShotStillPicker"],
    ["make a storyboard for a coffee ad", null],
    ["make a 6 shot storyboard from this beat sheet", null],
    ["show the flow map", "FlowMap"],
  ])("%s → %s", (message, kind) => expect(panelKind(at(message))).toBe(kind));

  it("only on a canvas; the frame panels may only read it", () => {
    expect(panelKind(at("propose a beat sheet", "library"))).toBeNull();
    expect(panelKind(at("show the storyboard strip", "library"))).toBeNull();
    for (const k of ["StoryboardStrip", "CoverageFlags", "ShotStillPicker"] as const) expect(panelTools(k)).toEqual(["get_canvas"]);
    expect(panelRules(at("show the storyboard strip"))[0]).toContain("for the storyboard v1 library");
  });

  it("the beat sheet rule's own example is a valid storyboard program", async () => {
    const { storyboardProgram } = await import("@/genui/lib/storyboard/source");
    const rule = panelRules(at("propose a beat sheet"))[1]!;
    const example = /root = BeatSheet\(.*?\}, \.\.\.\]\)/.exec(rule)![0].replace(", ...]", "]");
    expect(storyboardProgram(example)).not.toBeNull();
  });

  it("summarises a storyboard panel by its title and shot count", () => {
    expect(panelSummary({ libraryId: "storyboard", version: 1, source: 'root = StoryboardStrip("Teaser", ["a","b"])' })).toBe('Panel StoryboardStrip "Teaser": 2 shots');
    expect(panelSummary({ libraryId: "storyboard", version: 1, source: 'root = ShotStillPicker("Still", "a")' })).toBe('Panel ShotStillPicker "Still": 1 shot');
  });
});
