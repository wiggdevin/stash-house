// @vitest-environment node
/**
 * S4a decision 6 (S4a-1 done checks 11 and 12): the rule budget and the S4a-1 rule texts.
 * - Each site-capable intentRules variant (canvas scope, and canvas scope with siteStart, vision on and off) stays at
 *   or under 9,900 UTF-8 bytes and at or under its value at 88420e0 (each slice replaces or shortens lines).
 * - Every tool description stays at or under 4,000 characters (Claude Code cuts MCP descriptions at 4,096).
 */
import { describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("rule-budget");
const { intentRules, systemRules } = await import("@/agent-server/runner");
const { TOOL_DESCRIPTIONS } = await import("@stash/agent/tools");

const CEILING = 9_900;
// Measured at 88420e0 (unchanged at 0299ebd) with the requests below. The siteStart value depends on the frame id
// length: "fr_s" gives 7,653 B (the brief's 7,651 B used a two-character id).
const AT_88420E0 = { canvas: 7_157, siteStart: 7_653 } as const;
// W1-B1: the counts at 967c12ea (its base); the generation rules change by replacement only.
const AT_967C12EA = { canvas: 7_120, siteStart: 7_616 } as const;

const req = (siteStart: boolean) =>
  ({
    scope: { type: "canvas", canvasId: "c1" },
    message: "make me a site",
    context: { surface: "canvas", selectedNodeIds: [], itemIds: [], ...(siteStart ? { siteStart: { frameId: "fr_s" } } : {}) },
  }) as never;
const bytes = (siteStart: boolean, vision: boolean) => Buffer.byteLength(intentRules(req(siteStart), vision).join("\n"), "utf8");
const rules = (vision = true) => intentRules(req(false), vision);
const all = () => rules().join("\n");

describe("S4a-1 check 11: rule budget", () => {
  it.each([
    ["canvas, vision on", false, true],
    ["canvas, vision off", false, false],
    ["canvas with siteStart, vision on", true, true],
    ["canvas with siteStart, vision off", true, false],
  ] as const)("%s: at most 9,900 B and no growth over 88420e0", (_name, siteStart, vision) => {
    const n = bytes(siteStart, vision);
    expect(n).toBeLessThanOrEqual(CEILING);
    expect(n).toBeLessThanOrEqual(siteStart ? AT_88420E0.siteStart : AT_88420E0.canvas);
  });

  it("W1-B1: intentRules at or under 967c12ea (counts printed)", () => {
    const counts = {
      canvas: bytes(false, true),
      canvasNoVision: bytes(false, false),
      siteStart: bytes(true, true),
      siteStartNoVision: bytes(true, false),
      systemRules: Buffer.byteLength(systemRules(req(false), false), "utf8"),
      estimateDescription: TOOL_DESCRIPTIONS.estimate_generation.length,
    };
    console.log(`[rule-budget] ${JSON.stringify(counts)}`);
    // All four intentRules counts against both ceilings (fix batch 1 NIT); vision off is never larger than vision on.
    for (const [name, n, base] of [
      ["canvas", counts.canvas, AT_967C12EA.canvas],
      ["canvasNoVision", counts.canvasNoVision, AT_967C12EA.canvas],
      ["siteStart", counts.siteStart, AT_967C12EA.siteStart],
      ["siteStartNoVision", counts.siteStartNoVision, AT_967C12EA.siteStart],
    ] as const) {
      expect(n, name).toBeLessThanOrEqual(CEILING);
      expect(n, name).toBeLessThanOrEqual(base);
    }
  });

  it("W1-B2: to fill a board the chat estimates every shot in one turn, each with its frameId, and names Run all (by replacement)", () => {
    const gen = systemRules(req(false), false);
    expect(gen).toMatch(/every shot in this turn, each with its frameId/);
    expect(gen).toMatch(/Run all/);
    expect(gen).toMatch(/never start an image generation yourself/);
    // By replacement: the system rules do not grow past their size before W1-B2.
    expect(Buffer.byteLength(gen, "utf8")).toBeLessThanOrEqual(12039);
  });

  it("every tool description is at most 4,000 characters", () => {
    for (const [name, d] of Object.entries(TOOL_DESCRIPTIONS)) expect(d.length, name).toBeLessThanOrEqual(4_000);
  });
});

describe("S4a-1 check 12: rule texts", () => {
  it("the placeholder rule is gone; the copy rule replaces it", () => {
    expect(all()).not.toMatch(/placeholders such as/);
    expect(all()).not.toMatch(/clearly marked placeholder/);
    expect(rules()).toContain(
      "Write finished copy from the facts the user gave. Never write a placeholder ([Brand name], lorem ipsum) and never invent what only he knows (prices, address, email, people, quotes): leave it out and ask in one line for it.",
    );
  });

  it("one merged retry, warning and claim rule; no 'second write' sentence in the read-first rule", () => {
    expect(all()).not.toMatch(/do not make a second write for them/);
    expect(all()).not.toMatch(/a build result lists warnings/);
    const merged = rules().find((l) => l.startsWith("When a tool refuses an input"));
    expect(merged).toBe(
      "When a tool refuses an input or build_site warns of a removed attribute, read the field and allowed values it names, fix it and retry once. Report other warnings without a second write, except placeholder_text in your own text: one targeted change_site. Claim only what tool results show; say if site not checked.",
    );
    expect(merged).toMatch(/retry once/);
    expect(merged).toMatch(/placeholder_text/);
    expect(merged).toMatch(/not checked/);
    const readFirst = rules().find((l) => l.startsWith("To change a built site's structure or copy"))!;
    expect(readFirst).toMatch(/Address only elements you read: .* instead of changing part of it\. When change_site is refused as stale/);
  });

  it("the S3b-1 decision 13 rule is unchanged word for word", () => {
    expect(rules()).toContain(
      "When build_site is refused because the site has targeted changes since its last build, never answer with another full build: make the change with change_site, edit_site or rebuild_site_section, or tell the user he can replace the whole site from the site's own actions.",
    );
  });

  it("the size rule is shortened in place and keeps its phrases", () => {
    expect(rules()).toContain(
      "Bigger or smaller text or spacing: unless one width is named, change every size utility of that kind on the element in the same class op, the base one and each responsive one (text-5xl and md:text-7xl): remove each old token and add its new value with the same variant prefix. Tailwind is mobile-first, so for phones only add a max-sm: token (max-sm:text-4xl). Never say a size changed when any size on the element is unknown to you or its classes are clipped.",
    );
  });

  it("build_site's description holds the form pattern and the nav pattern", () => {
    const d = TOOL_DESCRIPTIONS.build_site;
    expect(d).toContain("Form preview: not connected yet.");
    expect(d).toContain('role="group"');
    expect(d).toContain("(form preview, not connected)");
    expect(d).toMatch(/never replace a form with a mailto: link/);
    expect(d).toMatch(/never invent an email address/i);
    expect(d).toContain("flex flex-wrap items-center justify-between gap-x-6 gap-y-2");
    expect(d).toContain("flex flex-wrap gap-x-4 gap-y-1");
    expect(d).toContain("overflow-x-auto whitespace-nowrap");
    expect(d).toMatch(/never hidden at base width/);
    expect(TOOL_DESCRIPTIONS.change_site.length).toBe(3_969);
  });
});
