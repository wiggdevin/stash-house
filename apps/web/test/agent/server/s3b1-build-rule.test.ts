// @vitest-environment node
/** S3b-1 decision 13: the chat rules never answer a has_targeted_changes refusal with another full build. */
import { describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("s3b1-build-rule");
const { intentRules } = await import("@/agent-server/runner");

const canvas = { scope: { type: "canvas", canvasId: "c1" }, message: "change the hero", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as never;

describe("decision 13 retry rule", () => {
  it("names the targeted-changes refusal, forbids another full build, and points at edit_site, rebuild_site_section and the person's actions", () => {
    const rule = intentRules(canvas).find((l) => /targeted changes since its last build/.test(l));
    expect(rule).toBeDefined();
    expect(rule).toMatch(/never answer with another full build/);
    expect(rule).toMatch(/edit_site or rebuild_site_section/);
    expect(rule).toMatch(/site's own actions/);
  });
});
