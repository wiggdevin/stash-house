/**
 * Spec 1F: get_app_guide. Every guide statement names a source file and a string that file holds; this test reads each
 * file, so a feature that changes under the guide fails here instead of the chat telling the user something stale.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_MODEL_REGISTRY, AGENT_TOOL_INPUTS, APP_GUIDE_TOPICS, FRAME_PRESETS, framePreset, SiteFrameViewSchema } from "@stash/schema";
import { APP_GUIDE, appGuide } from "../src/app-guide";
import { TOOL_DESCRIPTIONS } from "../src/tools";

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

describe("get_app_guide (Spec 1F)", () => {
  it("covers exactly the schema's topics", () => {
    expect(Object.keys(APP_GUIDE).sort()).toEqual([...APP_GUIDE_TOPICS].sort());
  });

  it.each(Object.entries(APP_GUIDE))("%s: every statement is backed by its source file", (_topic, t) => {
    expect(t.lines.length).toBeGreaterThan(0);
    for (const l of t.lines) expect(readFileSync(repo(l.source), "utf8"), `${l.source}: ${l.text}`).toContain(l.evidence);
  });

  it("names every chat model from the registry", () => {
    const text = APP_GUIDE["chat-models"].lines.map((l) => l.text).join(" ");
    for (const m of AGENT_MODEL_REGISTRY) expect(text).toContain(m.label);
    expect(text).toContain(`run on ${AGENT_MODEL_REGISTRY.map((m) => m.label).join(", ")};`);
  });

  // Review item 11: a line that states a number or a list is checked against the constant it states.
  it("the site sizes, the new-frame preset and the view widths match the schema", () => {
    const [sizes, created, , , option] = APP_GUIDE["site-sizes"].lines.map((l) => l.text);
    const sites = FRAME_PRESETS.filter((p) => p.makeType === "site");
    for (const p of sites) expect(sizes).toContain(`${p.label} (${p.width} × ${p.height})`);
    expect(sizes!.match(/×/g)).toHaveLength(sites.length);
    expect(created).toContain(framePreset("site-desktop")!.label);
    const widths = [...option!.matchAll(/\b(\d{3,4})\b/g)].map((m) => Number(m[1]));
    expect(widths).toEqual([1440, 390]);
    for (const w of widths) expect(SiteFrameViewSchema.safeParse({ width: w }).success).toBe(true);
    for (const p of sites.filter((p) => !widths.includes(p.width))) expect(SiteFrameViewSchema.safeParse({ width: p.width }).success).toBe(false);
  });

  it("no topic lists the topics; a topic returns its steps without sources; a bad topic fails the schema", () => {
    const list = JSON.parse(JSON.stringify(appGuide()));
    expect(list.topics.map((t: { topic: string }) => t.topic)).toEqual([...APP_GUIDE_TOPICS]);
    const save = JSON.parse(JSON.stringify(appGuide("save-from-web")));
    expect(save.steps.join(" ")).toMatch(/Right-click/);
    expect(save.steps.join(" ")).toMatch(/Region/);
    expect(JSON.stringify(save)).not.toContain("apps/extension");
    expect(AGENT_TOOL_INPUTS.get_app_guide.safeParse({ topic: "secrets" }).success).toBe(false);
    expect(TOOL_DESCRIPTIONS.get_app_guide.length).toBeLessThan(300);
  });
});
