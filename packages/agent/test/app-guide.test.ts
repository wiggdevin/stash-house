import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_MODEL_REGISTRY, AGENT_TOOL_INPUTS, APP_GUIDE_TOPICS, FRAME_PRESETS, framePreset, SiteFrameViewSchema } from "@stash/schema";
import { APP_GUIDE, appGuide } from "../src/app-guide";
import { TOOL_DESCRIPTIONS } from "../src/tools";

const repo = (p: string) => fileURLToPath(new URL(`../../../${p}`, import.meta.url));

describe("get_app_guide", () => {
  it.each(Object.entries(APP_GUIDE))("%s: every statement is backed by its source file", (_topic, t) => {
    expect(t.lines.length).toBeGreaterThan(0);
    for (const l of t.lines) expect(readFileSync(repo(l.source), "utf8"), `${l.source}: ${l.text}`).toContain(l.evidence);
  });

  it("covers all topics, models, site sizes/widths, and rejects invalid topics", () => {
    expect(Object.keys(APP_GUIDE).sort()).toEqual([...APP_GUIDE_TOPICS].sort());
    const modelsText = APP_GUIDE["chat-models"].lines.map((l) => l.text).join(" ");
    for (const m of AGENT_MODEL_REGISTRY) expect(modelsText).toContain(m.label);
    expect(modelsText).toContain(`run on ${AGENT_MODEL_REGISTRY.map((m) => m.label).join(", ")};`);

    const [sizes, created, , , option] = APP_GUIDE["site-sizes"].lines.map((l) => l.text);
    const sites = FRAME_PRESETS.filter((p) => p.makeType === "site");
    for (const p of sites) expect(sizes).toContain(`${p.label} (${p.width} × ${p.height})`);
    expect(sizes!.match(/×/g)).toHaveLength(sites.length);
    expect(created).toContain(framePreset("site-desktop")!.label);
    const widths = [...option!.matchAll(/\b(\d{3,4})\b/g)].map((m) => Number(m[1]));
    expect(widths).toEqual([1440, 390]);
    for (const w of widths) expect(SiteFrameViewSchema.safeParse({ width: w }).success).toBe(true);
    for (const p of sites.filter((p) => !widths.includes(p.width))) expect(SiteFrameViewSchema.safeParse({ width: p.width }).success).toBe(false);

    expect(JSON.parse(JSON.stringify(appGuide())).topics.map((t: { topic: string }) => t.topic)).toEqual([...APP_GUIDE_TOPICS]);
    const save = JSON.parse(JSON.stringify(appGuide("save-from-web")));
    expect(save.steps.join(" ")).toMatch(/Right-click[\s\S]*Region|Region[\s\S]*Right-click/);
    expect(JSON.stringify(save)).not.toContain("apps/extension");
    expect(AGENT_TOOL_INPUTS.get_app_guide.safeParse({ topic: "secrets" }).success).toBe(false);
    expect(TOOL_DESCRIPTIONS.get_app_guide.length).toBeLessThan(300);
  });

  it("answers the chat header and selection questions, and points to them", () => {
    const steps = (topic: "chat-controls" | "selecting") => (appGuide(topic) as { steps: string[] }).steps.join("\n");
    const controls = steps("chat-controls");
    expect(controls).toContain("On phones, only Pin to the bottom is available.");
    expect(controls).toContain("restores the pin");
    expect(controls).toContain("desktop side or bottom pin in this browser across reloads");
    for (const phrase of ["Search or ask sits at the bottom", "Enter searches by default", "Ctrl-Enter", "#rgb, #rrggbb", "decade and facade", "Grid modes in the top bar", "Cmd+A or Ctrl+A to select all loaded items"]) {
      expect(steps("selecting")).toContain(phrase);
    }
    expect(APP_GUIDE["agent-connect"].lines[0]!.text).toContain("Open More in the chat header, then Connect your own agent, or go to /connect-agents.");
    for (const re of [/Autonomous mode, on: /, /Autonomous mode, off: /, /on until the user turns it off/, /paid picture always needs the user's Run click/, /missing when the app runs with Google sign-in/, /New chat starts an empty chat/, /Parallel runs that have already started keep going/, /not in a built site frame, a hidden frame or a locked frame/, /Only the user can delete a chat/, /chat:new/]) expect(controls).toMatch(re);
    for (const re of [/Multi-select/, /Select all/, /Select loaded/, /at most 500 saves/, /1 to 4 images/, /Delete everywhere permanently deletes the user's own items/, /skips library originals and items picked only by part/]) expect(steps("selecting")).toMatch(re);
    expect(steps("selecting")).toContain("open More (…) for Remix and Setup");
    expect(steps("selecting")).toContain("Open More (…) for Save to…, Move, Copy, Remove, Remix, Setup and finally Delete everywhere");
    expect(steps("selecting")).toContain("X (Cancel)");
    expect(steps("selecting")).not.toContain("Done");
    expect(TOOL_DESCRIPTIONS.get_app_guide).toContain("Autonomous mode");
    expect(TOOL_DESCRIPTIONS.ui_command).toContain('"chat:new"');
  });
});
