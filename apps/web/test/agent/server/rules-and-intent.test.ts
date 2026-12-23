// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AGENT_MESSAGE_MAX, GEN_PROMPT_MAX, LOOP_ROUNDS_MAX, LOOP_SEATS_MAX, frictionInstructions, type AgentToolName, type ChatEvent, type ChatRequest } from "@stash/schema";
import { BASE, FAKE, ndjson, post, readRuns, systemArg, tempStore, withApproval } from "./helpers";

const dir = tempStore("rules-intent");
const { allowedTools, fencedRules, intentRules, summarize, systemRules } = await import("@/agent-server/runner");
const { lastMakeIdOf } = await import("@/agent-server/last-built");
const { FENCED_RUNS_MAX } = await import("@/agent-server/fence");
const { claudeDriver, TOOL_NAME_LINE } = await import("@/agent-server/drivers/claude");
const { agyDriver } = await import("@/agent-server/drivers/agy");
const { settleJobs } = await import("@/agent-server/state");
const { toolSummaryText } = await import("@/agent-ui/thread");
const { TOOL_DESCRIPTIONS, UNTRUSTED_PREFIX } = await import("@stash/agent/tools");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const estimateRoute = await import("@/app/api/generate/estimate/route");
const generateRoute = await import("@/app/api/generate/route");

const realHome = process.env.HOME, LIB = { type: "library" } as const, CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const req = (type: "canvas" | "library", extra: Record<string, unknown> = {}): ChatRequest => ({ scope: type === "canvas" ? { type: "canvas", canvasId: "c1" } : LIB, message: type === "canvas" ? "make me a site" : "hi", context: { surface: type, selectedNodeIds: [], itemIds: [], ...extra } });
const canvas = req("canvas"), library = req("library");
const sentMessage = (stdin: string) => { const at = stdin.indexOf("'s message: ") + "'s message: ".length, end = stdin.lastIndexOf("\n\n<untrusted_context>"); return stdin.slice(at, end > at ? end : undefined); };
const loadConv = async (id: string) => (await (await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=library`), { params: Promise.resolve({ id }) })).json()) as { messages: { role: string; text: string; events: ChatEvent[] }[] };

afterAll(async () => { process.env.HOME = realHome; await settleJobs(); rmSync(dir, { recursive: true, force: true }); });

describe("capabilities, siteStart & app-guide", () => {
  it("checks video capabilities, context.siteStart precedence, and app-guide limits", () => {
    for (const [scope, has] of [["canvas", true], ["library", false]] as const) {
      const r = req(scope), rules = systemRules(r, true);
      expect([allowedTools(r).has("make_clip"), allowedTools(r).has("render_motion")]).toEqual([has, has]);
      expect(rules).toMatch(/no AI video generator/i);
      if (has) { expect(rules).toMatch(/make_clip/); expect(rules).toMatch(/render_motion/); }
      else { expect(rules).toMatch(/on a canvas/i); expect(rules).not.toMatch(/cannot generate new video or cut clips/i); }
    }
    expect(systemRules(req("canvas", { selectedNodeIds: ["f1"] }), true)).not.toMatch(/siteStart|one empty site frame/);
    expect(systemRules(library, true)).not.toMatch(/siteStart/);
    const start = systemRules(req("canvas", { selectedNodeIds: ["f1"], siteStart: { frameId: "f1", makeId: null } }), true);
    for (const re of [/frame f1[^\n]*siteStart[^\n]*build_site[^\n]*leave frameId out[^\n]*Make no other frame/, /before the lastBuilt and mobile-site rules/, /Answer first still applies/]) expect(start).toMatch(re);

    const guide = readFileSync(fileURLToPath(new URL("../../../../../packages/agent/src/app-guide.ts", import.meta.url)), "utf8");
    const W = ["zero", "one", "two", "three", "four", "five"];
    expect(guide).toContain(`Up to ${W[FENCED_RUNS_MAX]} such runs work on ${W[FENCED_RUNS_MAX]} frames of one canvas at once`);
    expect(guide).toContain(`two or ${W[LOOP_SEATS_MAX]} chat models as seats`);
    expect(guide).toContain(`for up to ${W[LOOP_ROUNDS_MAX]} rounds`);
  });
});

describe("site rules, rule budget & tool descriptions", () => {
  const rules = intentRules(canvas), all = rules.join("\n"), rule = (start: string) => rules.find((l) => l.startsWith(start));
  const bytes = (siteStart: boolean, vision: boolean) => Buffer.byteLength(intentRules(req("canvas", siteStart ? { siteStart: { frameId: "fr_s" } } : {}), vision).join("\n"), "utf8");

  it.each([["canvas, vision on", false, true, 7_120], ["canvas, vision off", false, false, 7_120], ["siteStart, vision on", true, true, 7_616], ["siteStart, vision off", true, false, 7_616]] as const)("budget %s stays within ceiling and baseline", (_n, siteStart, vision, base) => {
    const n = bytes(siteStart, vision);
    expect(n).toBeLessThanOrEqual(9_900); expect(n).toBeLessThanOrEqual(base);
  });

  it("checks generation rules, tool description ceiling, build_site patterns, and site rules", () => {
    const gen = systemRules(canvas, false);
    for (const re of [/every shot in this turn, each with its frameId/, /Run all/, /never start an image generation yourself/]) expect(gen).toMatch(re);
    expect(Buffer.byteLength(gen, "utf8")).toBeLessThanOrEqual(12_039);
    for (const [name, d] of Object.entries(TOOL_DESCRIPTIONS)) expect(d.length, name).toBeLessThanOrEqual(4_000);
    expect(TOOL_DESCRIPTIONS.change_site.length).toBe(3_969);
    for (const p of ["Form preview: not connected yet.", 'role="group"', "(form preview, not connected)", /never replace a form with a mailto: link/, /never invent an email address/i, "flex flex-wrap items-center justify-between gap-x-6 gap-y-2", "flex flex-wrap gap-x-4 gap-y-1", "overflow-x-auto whitespace-nowrap", /never hidden at base width/])
      expect(TOOL_DESCRIPTIONS.build_site)[typeof p === "string" ? "toContain" : "toMatch"](p as never);

    expect(all).not.toMatch(/placeholders such as|clearly marked placeholder|do not make a second write for them|a build result lists warnings/);
    expect(rules).toContain("Write finished copy from the facts the user gave. Never write a placeholder ([Brand name], lorem ipsum) and never invent what only he knows (prices, address, email, people, quotes): leave it out and ask in one line for it.");
    expect(rule("When a tool refuses an input")).toBe("When a tool refuses an input or build_site warns of a removed attribute, read the field and allowed values it names, fix it and retry once. Report other warnings without a second write, except placeholder_text in your own text: one targeted change_site. Claim only what tool results show; say if site not checked.");
    expect(rule("To change a built site's structure or copy")).toMatch(/Address only elements you read: .* instead of changing part of it\. When change_site is refused as stale/);
    expect(rules).toContain("When build_site is refused because the site has targeted changes since its last build, never answer with another full build: make the change with change_site, edit_site or rebuild_site_section, or tell the user he can replace the whole site from the site's own actions.");
    expect(rules).toContain("Bigger or smaller text or spacing: unless one width is named, change every size utility of that kind on the element in the same class op, the base one and each responsive one (text-5xl and md:text-7xl): remove each old token and add its new value with the same variant prefix. Tailwind is mobile-first, so for phones only add a max-sm: token (max-sm:text-4xl). Never say a size changed when any size on the element is unknown to you or its classes are clipped.");
    expect(rules).toContain("When a build needs images, use fitting items from the inspiration or the library (search_library finds them; items it returns may go into a site on any canvas) before falling back to gradients or flat colour, and say in your reply which you used.");

    for (const [prefix, pats] of [
      ["Site pages:", [/one page unless the user asks for more or names pages/, /at most six/, /"index"/, /short lower-case/, /site-unique key/, /shared header[^.]*every page/, /footer/, /anchor-/]],
      ["To change a built site's style", [/style ops \(class, palette, fonts, media\)/, /never a rebuild or a section rewrite/, /read_site page and stashId/, /classesClipped is a fixed 1,024-character cut, so say what you could not change instead of reading again/, /no_effect.*class_conflict.*bad_value, follow change_site's guidance for that op/, /On needs_rebuild, tell the user a rebuild from the stored description is needed; never rebuild for a targeted request/]],
      ["A palette taken from a reference", [/get_selection items\[\]\.colors/, /complete read_site theme\.colors, in one palette op recolor list/, /never map a colour to itself or an unverified one\); when classes use slots \(bg-p1\), set colors in the same palette op, keeping slot order and every used slot/, /When theme\.truncated is true or a section you need reads truncated, write nothing and report what you could not see/, /keep light colours light and dark colours dark/, /theme\.named lists/, /in the same change_site call/, /Never use apply_palette on a built site/]],
      ["Fonts on a built site", [/search_library \(kind font-family\).*fonts op.*class ops.*same change_site call\. An explicit font-serif or font-mono on a target \(any variant\) keeps that stack: replace it too/]],
      ["Images on a built site", [/only fitting, rights-appropriate library or user-store items/, /never a remote URL/, /A media op only swaps the source of an image that is already there/, /To add an image where there is none, or to change the layout around one .* one section op rebuilt from a complete detail read of that section, keeping its other copy, links and alt text/, /if the read is truncated, read narrower first; if it is still truncated or anything is clipped, say so instead/, /If no fitting image exists, still make the layout change the user asked for and report the image as blocked; never pass off a placeholder/]],
    ] as const) { const r = rule(prefix); expect(r, prefix).toBeDefined(); for (const p of pats) expect(r).toMatch(p); }
    expect(intentRules(library).some((l) => /^(Site pages:|To change a built site's style|Bigger or smaller|A palette taken|Fonts on a built|Images on a built)/.test(l))).toBe(false);
  });
});

describe("warning summaries, tool-name line, prompt length & synthetic entries", () => {
  it("formats build_site / change_site warning summaries and enforces Claude-only tool-name line", async () => {
    const MAKE = "m_" + "c".repeat(32), raw = (warnings: string[]) => `${UNTRUSTED_PREFIX}\n${JSON.stringify({ makeId: MAKE, rev: 2, warnings })}`;
    const ev = (name: string, summary: string) => ({ role: "assistant", events: [{ type: "tool_result", name, ok: true, summary }] }) as never;
    for (const name of ["build_site", "change_site"] as const) expect(summarize(name, raw([]))).toBe(`site rev 2, make ${MAKE}`);
    const s = summarize("change_site", raw(["palette closely matches reference it_a (#ff6f59, #254441); derive it", "line\nbreak"]));
    expect([s, lastMakeIdOf([ev("change_site", s)]), toolSummaryText({ name: "change_site", summary: s } as never)]).toEqual([`site rev 2; warnings: palette closely matches reference it_a (#ff6f59, #254441); derive it | line break, make ${MAKE}`, MAKE, "site rev 2; warnings: palette closely matches reference it_a (#ff6f59, #254441); derive it | line break"]);
    const bounded = summarize("build_site", raw(Array.from({ length: 6 }, (_, i) => `${i}`.repeat(300))));
    const add = bounded.slice("site rev 2".length, bounded.length - `, make ${MAKE}`.length);
    expect([add, add.length <= 400, lastMakeIdOf([ev("build_site", bounded)])]).toEqual([`; warnings: ${"0".repeat(120)} | ${"1".repeat(120)} | ${"2".repeat(120)} (+3 more)`, true, MAKE]);
    const noId = summarize("build_site", `${UNTRUSTED_PREFIX}\n${JSON.stringify({ rev: 2, warnings: [`note, make ${MAKE}`] })}`);
    expect([noId, lastMakeIdOf([ev("build_site", noId)]), summarize("edit_site", raw(["w"]))]).toEqual(["site rev 2", null, `site rev 2, make ${MAKE}`]);

    const PREFIX = "mcp__stash__";
    expect(TOOL_NAME_LINE).toBe("Tool names: every tool is called as mcp__stash__<name> (view_items is mcp__stash__view_items). A short name alone fails.");
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    expect((await ndjson(await chat.POST(post("/api/agent/chat", { scope: LIB, context: CTX, message: "find red things" }))).rest()).at(-1)).toMatchObject({ type: "done" });
    const sys = systemArg(readRuns(dir).at(-1)!.argv);
    expect([sys.split("\n").at(-1), sys.split(TOOL_NAME_LINE).length]).toEqual([TOOL_NAME_LINE, 2]);
    expect(sys.indexOf(frictionInstructions.trim().split("\n")[0]!)).toBeLessThan(sys.indexOf(TOOL_NAME_LINE));

    const base = { model: "claude-opus-5-6", system: "Fixed rules", prompt: "p", workRoot: dir, conversationId: "c", own: new Set(), stopped: () => false, mcp: { command: "node", args: [], env: {} }, allowed: new Set<AgentToolName>(["view_items"]) };
    for (const resume of [null, "0b6f6f4e-2c1d-4c1a-9a51-6f1e2d3c4b5a"]) expect(systemArg((await claudeDriver.prepare({ ...base, resume } as never)).launch.args)).toBe(`Fixed rules\n${TOOL_NAME_LINE}`);
    const shared = [systemRules(canvas, true, true, true), systemRules(canvas, false, false, false), systemRules(library, true, true, false), fencedRules(canvas, "fr_1", new Set<AgentToolName>(["view_frame", "place_item"]), true)].map((x) => `${x}\n${frictionInstructions}`);
    for (const x of shared) expect(x).not.toContain(PREFIX);

    const work = realpathSync(mkdtempSync(join(tmpdir(), "agy-names-")));
    try {
      const run = await agyDriver.prepare({ ...base, model: "gemini-4-neon-high", resume: null, system: shared[0]!, workRoot: work, conversationId: "names" } as never);
      const gemini = readFileSync(join(work, "agy", "names", ".gemini", "GEMINI.md"), "utf8");
      expect(gemini).toContain(shared[0]!.split("\n")[0]!); expect(gemini).not.toContain(PREFIX); run.dispose?.();
    } finally { rmSync(work, { recursive: true, force: true }); }

    const home = mkdtempSync(join(dir, "home-")); mkdirSync(join(home, ".codex")); writeFileSync(join(home, ".codex", "auth.json"), "{}");
    process.env.HOME = home; process.env.STASH_CODEX_BIN = FAKE("codex");
    try {
      expect((await ndjson(await chat.POST(post("/api/agent/chat", { scope: LIB, context: CTX, model: "gpt-6.3-astra", message: "and blue?" }))).rest()).at(-1)).toMatchObject({ type: "done", answer: "Codex answer." });
      const dev = readRuns<{ argv: string[] }>(dir, "agent-work/codex-home/work/codex-runs.jsonl").at(-1)!.argv.find((a) => a.startsWith("developer_instructions="))!;
      expect(dev.length).toBeGreaterThan(1000); expect(dev).not.toContain(PREFIX);
    } finally { process.env.HOME = realHome; }
  });

  it.each([["5,000 ASCII chars", "a".repeat(4997) + "END", true], ["100,000 3-byte UTF-8 chars", "あ".repeat(99_997) + "END", false], ["100,000 code points with emoji", "a".repeat(AGENT_MESSAGE_MAX - 4) + "😀END", false]] as const)("accepts %s untouched", async (_l, msg, checkStored) => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: msg, context: CTX }));
    expect(res.status).toBe(200);
    const start = (await ndjson(res).rest()).find((e) => e.type === "start");
    expect(sentMessage(readRuns(dir).at(-1)!.stdin)).toBe(msg);
    if (checkStored) expect((await loadConv(start!.conversationId)).messages[0]!.text).toBe(msg);
  });

  it("refuses over-limit prompts and handles resumed <synthetic> entries", async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    for (const msg of ["a".repeat(AGENT_MESSAGE_MAX - 3) + "😀END", "x".repeat(AGENT_MESSAGE_MAX + 500)]) {
      const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message: msg, context: CTX })), events = await ndjson(res).rest();
      expect([res.status, events]).toEqual([400, [expect.objectContaining({ type: "error", code: "bad_input", message: expect.stringContaining("100,000") })]]);
    }
    const over = { mode: "generate" as const, prompt: "p".repeat(GEN_PROMPT_MAX + 500), sources: [] };
    const est = await estimateRoute.POST(post("/api/generate/estimate", over)), gen = await generateRoute.POST(post("/api/generate", await withApproval({ ...over, maxCredits: 100 })));
    expect([est.status, ((await est.json()) as { error: string }).error, gen.status, ((await gen.json()) as { error: string }).error]).toEqual([400, expect.stringContaining("4,000"), 400, expect.stringContaining("4,000")]);

    const SYNTHETIC = "No response requested.", NO_ANSWER = "The agent ended without an answer. You can send the message again.";
    const run = async (message: string) => {
      process.env.STASH_CLAUDE_BIN = FAKE("paced");
      const res = await chat.POST(post("/api/agent/chat", { scope: LIB, message, context: CTX })); expect(res.status).toBe(200);
      const events = await ndjson(res).rest(), start = events[0] as Extract<ChatEvent, { type: "start" }>;
      return { events, start, last: events.at(-1)!, reply: (await loadConv(start.conversationId)).messages.at(-1)! };
    };
    const r1 = await run("pace synthetic");
    expect(JSON.stringify(r1.events)).not.toContain(SYNTHETIC);
    expect([r1.last, r1.reply.text]).toEqual([expect.objectContaining({ type: "done", answer: "Checked the canvas; picking up where I stopped." }), "Checked the canvas; picking up where I stopped."]);

    const spy = vi.spyOn(console, "info");
    try {
      const r2 = await run("pace synthetic-end");
      expect(JSON.stringify(r2.events)).not.toContain(SYNTHETIC);
      expect([r2.last, r2.reply.text, r2.reply.events.filter((e) => e.type === "error")]).toEqual([{ type: "error", code: "agent_error", message: NO_ANSWER }, "", [{ type: "error", code: "agent_error", message: NO_ANSWER }]]);
      expect(spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[agent] run end ") && l.includes(r2.start.runId)).map((l) => (JSON.parse(l.slice("[agent] run end ".length)) as { reason: string }).reason)).toEqual(["error"]);
    } finally { spy.mockRestore(); }

    const r3 = await run("pace synthetic-delta");
    expect([JSON.stringify(r3.events).includes(SYNTHETIC), r3.last, r3.reply.text.includes(SYNTHETIC)]).toEqual([false, { type: "error", code: "agent_error", message: NO_ANSWER }, false]);
    const r4 = await run("pace synthetic-api");
    expect([r4.events.filter((e) => e.type === "text_delta"), r4.events.filter((e) => e.type === "text"), r4.last, r4.reply.text]).toEqual([[], [{ type: "text", text: "API Error: the service is overloaded." }], expect.objectContaining({ type: "done", answer: "API Error: the service is overloaded." }), "API Error: the service is overloaded."]);
  });
});
