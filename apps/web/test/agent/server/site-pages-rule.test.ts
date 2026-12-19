// @vitest-environment node
/** S3a-1 decision 9: the canvas chat rules say how many pages a site gets and how they link. */
import { describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("site-pages-rule");
const { intentRules } = await import("@/agent-server/runner");

const canvas = { scope: { type: "canvas", canvasId: "c1" }, message: "make me a site", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as never;
const library = { scope: { type: "library" }, message: "hi", context: { surface: "library", selectedNodeIds: [], itemIds: [] } } as never;

describe("site pages rule", () => {
  it("a canvas chat gets one rule with the page count, home path, keys, shared header and footer, and anchors", () => {
    const rule = intentRules(canvas).find((l) => l.startsWith("Site pages:"));
    expect(rule).toBeDefined();
    expect(rule).toMatch(/one page unless the user asks for more or names pages/);
    expect(rule).toMatch(/at most six/);
    expect(rule).toMatch(/"index"/);
    expect(rule).toMatch(/short lower-case/);
    expect(rule).toMatch(/site-unique key/);
    expect(rule).toMatch(/shared header[^.]*every page/);
    expect(rule).toMatch(/footer/);
    expect(rule).toMatch(/anchor-/);
  });

  it("a library chat has no site pages rule", () => {
    expect(intentRules(library).some((l) => l.startsWith("Site pages:"))).toBe(false);
  });
});
