// @vitest-environment node
/**
 * Dock intent decision 3 (amendment 2026-12-08, Neon audit D1): a question, or a request for a prompt, options or
 * advice, gets a chat answer, never a proposal panel. Requests that name a panel still open it.
 */
import { describe, expect, it } from "vitest";
import type { ChatRequest } from "@stash/schema";
import { panelKind } from "@/agent-server/genui";

const at = (message: string): ChatRequest => ({
  scope: { type: "canvas", canvasId: "c1" },
  message,
  context: { surface: "canvas", selectedNodeIds: [], itemIds: [] },
});

describe("panelKind answers first (decision 3)", () => {
  it.each([
    "How would you plan a campaign for this coffee brand?",
    "Is there a prompt you would give me to create a campaign?",
    "What would you suggest for a palette for dusk?",
    "Should I plan a campaign around the launch?",
    "Would you propose a beat sheet for this?",
    "Give me a prompt for a dusk palette",
    "Suggest some options for a beat sheet",
    "I need advice: create a campaign or not?",
    "design me a landing page for a coffee brand, to look at on a mobile phone. Is there a prompt you would give me for that?",
    // Neon review WARN 6: any question ending in "?" unless it is a polite command; more starters; "prompt" anywhere.
    "Is it worth planning a campaign?",
    "Do we need to start a campaign?",
    "Can we plan a campaign, or just run one ad?",
    "For this coffee brand, should I plan a campaign?",
    "Give me prompt ideas to plan a campaign",
    "Could you plan a campaign or should I?",
    "Could you plan a campaign, should we?",
    "plan a campaign for the launch?",
    "Does this need a new palette",
    "Before the launch, can we plan a campaign",
  ])("%s → null", (message) => expect(panelKind(at(message))).toBeNull());

  it.each([
    ["plan a campaign for the spring launch", "CampaignBrief"],
    ["suggest a palette for dusk", "Palette"],
    ["propose a beat sheet", "BeatSheet"],
    ["Can you suggest motion presets for the hero", "MotionAudition"],
    ["Can you suggest a palette for dusk?", "Palette"],
    ["Could you plan a campaign for the spring launch?", "CampaignBrief"],
  ] as const)("%s → %s (still a panel)", (message, kind) => expect(panelKind(at(message))).toBe(kind));
});
