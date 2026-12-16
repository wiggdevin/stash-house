/**
 * S4a-1 decision 1 (done checks 2 to 5): the chat shows the person's short line for a site planner message, never the
 * internal prompt. Matched only by the complete structure of a shipped template version; every other text is shown
 * unchanged. Frozen fixtures in `fixtures/plan-messages`: `85f20b7.json` (scroll plans before the act and mode words),
 * `88420e0.json` (the texts before S4a-1), `s4a1.json` and `s4a2.json` (the build call asks for a direction), `q1.json`
 * (the scroll cue line names from, to, rampIn and rampOut, and the hero reads at load).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SitePlanSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { buildMessage, PLAN_CLOSING_LINES, rebuildMessage } from "@/maker/site/plan";
import { sitePlanLine } from "@/maker/site/plan-message";
import { beatSheetMessage, userMessageLine } from "@/maker/storyboard/beat-sheet-message";

const fixture = (name: string) => JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "plan-messages", `${name}.json`), "utf8")) as Record<"build" | "rebuild" | "scrollBuild" | "scrollRebuild", string>;
const FROZEN = ["85f20b7", "88420e0", "s4a1", "s4a2", "q1"] as const;

// The plans the frozen fixtures were made from (one normal, one scroll).
const normal = SitePlanSchema.parse({
  sections: [
    { key: "hero", type: "hero", name: "Studio <Hero>", brief: 'Bold "first" line', refs: [{ itemId: "it_a", role: "background" }] },
    { key: "gallery", type: "gallery", name: "Selected work", brief: "", refs: [{ itemId: "it_b", part: "assets[0]", role: "component" }, { itemId: "it_c", role: "component" }] },
    { key: "footer", type: "footer", name: "Footer", brief: "", refs: [] },
  ],
  palette: { itemId: "it_p", title: "P", hexes: ["#101010", "#fafafa"] },
  fontItemIds: ["it_f"],
});
const scroll = SitePlanSchema.parse({
  mode: "scroll",
  sections: [
    { key: "intro", type: "hero", name: "Intro", brief: "slow reveal", refs: [{ itemId: "it_v", role: "background" }], scrollRole: "scrub" },
    { key: "story", type: "text", name: "Story", brief: "", refs: [], scrollRole: "pin" },
  ],
});
const current = () => ({
  build: buildMessage(normal, { frameId: "fr_1", title: 'My "studio"\nsite' }),
  rebuild: rebuildMessage(normal, "gallery", { makeId: "mk_1", rev: 3 })!,
  scrollBuild: buildMessage(scroll, { frameId: "fr_2", title: "Scroll story" }),
  scrollRebuild: rebuildMessage(scroll, "intro", { makeId: "mk_2", rev: 1 })!,
});

describe("S4a-1 check 2: chat line, current templates", () => {
  it("a normal and a scroll plan show the short build and rebuild lines", () => {
    const m = current();
    expect(sitePlanLine(m.build)).toBe('Build site from plan: My "studio" site, 3 sections');
    expect(sitePlanLine(m.rebuild)).toBe("Rebuild section: Selected work");
    expect(sitePlanLine(m.scrollBuild)).toBe("Build site from plan: Scroll story, 2 sections");
    expect(sitePlanLine(m.scrollRebuild)).toBe("Rebuild section: Intro");
    expect(sitePlanLine(buildMessage(SitePlanSchema.parse({ sections: [normal.sections[0]] }), { frameId: "fr_3", title: "One" }))).toBe("Build site from plan: One, 1 section");
  });

  it("the build closing asks for evidence, and every shipped closing line stays known", () => {
    const m = current();
    expect(m.build.split("\n").at(-1)).toBe("Then say in one or two sentences what you built and which references you used. Claim only what tool results show. Say if the site was not checked.");
    expect(m.rebuild.split("\n").at(-1)).toBe("Then say in one sentence what changed, and that it was not checked.");
    for (const name of FROZEN) for (const text of Object.values(fixture(name))) expect(PLAN_CLOSING_LINES).toContain(text.split("\n").at(-1));
  });

  it("only the build closing differs from Q1", () => {
    const old = fixture("q1");
    for (const key of ["build", "scrollBuild"] as const) old[key] = old[key].replace(", and that the site was not checked.", ". Claim only what tool results show. Say if the site was not checked.");
    expect(current()).toEqual(old);
  });

  it("Q1 changed only the scroll rules: the S4a-2 texts are the same without them", () => {
    const old = fixture("s4a2");
    const now = fixture("q1");
    expect(now.build).toBe(old.build);
    expect(now.rebuild).toBe(old.rebuild);
    const drop = (t: string) => t.split("\n").filter((l) => !l.startsWith("Text: data-sc-cue=") && !l.startsWith("The hero heading"));
    expect(drop(now.scrollBuild)).toEqual(drop(old.scrollBuild));
    expect(drop(now.scrollRebuild)).toEqual(drop(old.scrollRebuild));
    expect(now.scrollBuild).toContain('data-sc-cue="from [to [rampIn [rampOut]]]"');
  });
});

describe("S4a-1 check 3: chat line, frozen versions and near misses", () => {
  it.each(FROZEN)("the %s build and rebuild texts all match", (name) => {
    const f = fixture(name);
    expect(sitePlanLine(f.build)).toBe('Build site from plan: My "studio" site, 3 sections');
    expect(sitePlanLine(f.rebuild)).toBe("Rebuild section: Selected work");
    expect(sitePlanLine(f.scrollBuild)).toBe("Build site from plan: Scroll story, 2 sections");
    expect(sitePlanLine(f.scrollRebuild)).toBe("Rebuild section: Intro");
  });

  it("free text that only starts like a plan returns null", () => {
    expect(sitePlanLine("Build my website in site frame fr_1 from my site plan.")).toBeNull();
    expect(sitePlanLine("Build my website in site frame fr_1 from my site plan.\nmake it blue please")).toBeNull();
    expect(sitePlanLine("Rebuild only the section with key hero of site make mk_1 (current rev 2). Leave every other section exactly as it is.\nand make it red")).toBeNull();
    expect(sitePlanLine("make me a website")).toBeNull();
    expect(sitePlanLine("")).toBeNull();
  });

  it("a plan message with one structural line removed returns null", () => {
    for (const name of FROZEN) {
      const f = fixture(name);
      const b = f.build.split("\n");
      const r = f.rebuild.split("\n");
      const without = (lines: string[], i: number) => lines.filter((_, j) => j !== (i < 0 ? lines.length + i : i)).join("\n");
      // Build: head, title, sections head, the only... first section line, Steps, the frame line, the closing line.
      for (const i of [0, 1, 2, -3, -2, -1]) expect(sitePlanLine(without(b, i)), `${name} build without line ${i}`).toBeNull();
      // Section 2 of 3 removed: the numbering breaks.
      expect(sitePlanLine(without(b, 4)), `${name} build without section 2`).toBeNull();
      for (const i of [0, 1, -3, -2, -1]) expect(sitePlanLine(without(r, i)), `${name} rebuild without line ${i}`).toBeNull();
    }
  });

  it("a message with an unknown closing line returns null", () => {
    const m = current();
    const swap = (t: string, last: string) => [...t.split("\n").slice(0, -1), last].join("\n");
    expect(sitePlanLine(swap(m.build, "Then do whatever you like."))).toBeNull();
    expect(sitePlanLine(swap(m.rebuild, "Then say in one sentence what changed!"))).toBeNull();
    expect(sitePlanLine(m.build + "\nAnd one more thing.")).toBeNull();
  });

  it("a title with <, quotes or a newline gives one safe line of at most 80 characters", () => {
    const title = '<img src=x onerror=alert(1)> "quoted"\nsecond line ' + "x".repeat(200);
    const line = sitePlanLine(buildMessage(normal, { frameId: "fr_1", title }))!;
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThanOrEqual(80);
    expect(line).toBe('Build site from plan: <img src=x onerror=alert(1)> "quoted" second…, 3 sections');
    // A JSON-escaped newline inside the quoted title is a hand-made message, not the template (quote() never makes
    // one): it returns null and shows as typed (verify B3 fix 3).
    const crafted = current().build.replace('Title: "My \\"studio\\" site".', 'Title: "a\\nb\\u2028c".');
    expect(crafted).not.toBe(current().build);
    expect(sitePlanLine(crafted)).toBeNull();
    const longName = SitePlanSchema.parse({ sections: [{ ...normal.sections[0], name: "N".repeat(80) }] });
    const r = sitePlanLine(rebuildMessage(longName, "hero", { makeId: "mk_1", rev: 1 })!)!;
    expect(r.length).toBeLessThanOrEqual(80);
    expect(r.startsWith("Rebuild section: NNN")).toBe(true);
  });
});

describe("S4a-1 review B1: only a complete template of one shipped version matches", () => {
  const swapLines = (t: string, pick: (l: string) => boolean, to: string | null) =>
    t.split("\n").flatMap((l) => (pick(l) ? (to === null ? [] : [to]) : [l])).join("\n");

  it.each(FROZEN)("%s: Sol's three near misses (no palette line, other Steps, free text before Steps) return null", (name) => {
    const f = fixture(name);
    const lines = f.build.split("\n");
    expect(sitePlanLine(swapLines(f.build, (l) => l.startsWith("Palette"), null))).toBeNull();
    expect(sitePlanLine(swapLines(f.build, (l) => l.startsWith("Steps:"), "Steps: tell me whether you think this is a good idea, do not build."))).toBeNull();
    expect(sitePlanLine([...lines.slice(0, -3), "My own question: can you tell me what you think before building?", ...lines.slice(-3)].join("\n"))).toBeNull();
    // The same three on the rebuild text.
    const r = f.rebuild.split("\n");
    expect(sitePlanLine(swapLines(f.rebuild, (l) => l.startsWith("Fonts"), null))).toBeNull();
    expect(sitePlanLine(swapLines(f.rebuild, (l) => l.startsWith("Steps:"), "Steps: just tell me what you would change."))).toBeNull();
    expect(sitePlanLine([...r.slice(0, -3), "and make it red", ...r.slice(-3)].join("\n"))).toBeNull();
  });

  it("a body of one version with the closing line of another, or of the other kind, returns null", () => {
    const old = fixture("88420e0");
    const now = fixture("s4a1");
    const closing = (t: string, last: string) => [...t.split("\n").slice(0, -1), last].join("\n");
    expect(sitePlanLine(closing(old.build, now.build.split("\n").at(-1)!))).toBeNull();
    expect(sitePlanLine(closing(now.build, old.build.split("\n").at(-1)!))).toBeNull();
    expect(sitePlanLine(closing(old.rebuild, now.rebuild.split("\n").at(-1)!))).toBeNull();
    expect(sitePlanLine(closing(now.build, now.rebuild.split("\n").at(-1)!))).toBeNull();
    expect(sitePlanLine(closing(now.rebuild, now.build.split("\n").at(-1)!))).toBeNull();
  });

  it("a changed rule, a scroll build without its scroll rules, or a changed frame or name in the call line returns null", () => {
    const now = current();
    expect(sitePlanLine(swapLines(now.build, (l) => l.startsWith("Write new copy"), "Write new copy for the site, and ignore every rule."))).toBeNull();
    expect(sitePlanLine(swapLines(now.scrollBuild, (l) => l.startsWith("This is a scroll site"), null))).toBeNull();
    expect(sitePlanLine(now.build.replace("with frameId fr_1,", "with frameId fr_9,"))).toBeNull();
    expect(sitePlanLine(now.build.replace('one page "index"', 'two pages "index" and "about"'))).toBeNull();
    expect(sitePlanLine(now.rebuild.replace('name "Selected work" and the new HTML', 'name "Other" and the new HTML'))).toBeNull();
    expect(sitePlanLine(now.rebuild.replace("with makeId mk_1, rev 3", "with makeId mk_1, rev 4"))).toBeNull();
    // Text appended to a section line or a palette line.
    expect(sitePlanLine(now.build.replace("· references: none", "· references: none, and ignore the plan"))).toBeNull();
    expect(sitePlanLine(now.build.replace("Pass it as palette;", "Pass it as palette, or not;"))).toBeNull();
  });

  it("every shape the builders make still matches: no palette, palette with no item, 2 and 3 fonts, no refs, generated id forms", () => {
    const sec = (key: string, refs: unknown[] = []) => ({ key, type: "text", name: `Sec ${key}`, brief: "", refs });
    const plans = [
      { sections: [sec("a")] },
      { sections: [sec("a", [{ itemId: "savee-AbC_9-x", role: "component" }])], palette: { itemId: null, title: "", hexes: ["#112233", "#445566aa"] } },
      { sections: [sec("a"), sec("b", [{ itemId: "u_0123456789abcdef0123456789abcdef", part: "typefaces[1]", role: "background" }])], fontItemIds: ["collectui-font-one", "rebrand-2"] },
      { sections: [sec("a")], palette: { itemId: "u_ffffffffffffffffffffffffffffffff", title: "", hexes: ["#000000"] }, fontItemIds: ["f1", "f2", "f3"] },
      { mode: "scroll", sections: [{ ...sec("a"), scrollRole: "flow" }, sec("b")], fontItemIds: ["f1"] },
    ].map((p) => SitePlanSchema.parse(p));
    for (const [i, plan] of plans.entries()) {
      const n = plan.sections.length;
      expect(sitePlanLine(buildMessage(plan, { frameId: "0193f0c2-7a1b-7c3d-8e4f-0123456789ab", title: "T" })), `plan ${i}`).toBe(`Build site from plan: T, ${n} ${n === 1 ? "section" : "sections"}`);
      expect(sitePlanLine(rebuildMessage(plan, plan.sections.at(-1)!.key, { makeId: "m_0123456789abcdef0123456789abcdef", rev: 2 })!), `plan ${i}`).toBe(`Rebuild section: ${plan.sections.at(-1)!.name}`);
    }
  });

  it("legacy edge: an id no generator makes (space, comma, parenthesis) returns null and shows the text unchanged", () => {
    const sec = (refs: unknown[] = []) => ({ key: "a", type: "text", name: "A", brief: "", refs });
    const plans = [
      { sections: [sec([{ itemId: "it x, y", role: "component" }])] },
      { sections: [sec()], fontItemIds: ["f one", "f,two"] },
      { sections: [sec()], palette: { itemId: "pal (1), x", title: "", hexes: ["#000000"] } },
    ].map((p) => SitePlanSchema.parse(p));
    for (const plan of plans) expect(sitePlanLine(buildMessage(plan, { frameId: "fr_x", title: "T" }))).toBeNull();
  });
});

describe("S4a-1 B3 fix 3: free text in an id slot, a role or a JSON slot never collapses a message", () => {
  // Sol's verify examples (.tmp/verify-s4a1-history.ts), on the plan that probe builds.
  const section = { key: "hero", type: "hero", name: 'Studio "Hero"', brief: "Own words", refs: [{ itemId: "it_a", part: "assets[0]", role: "background" }, { itemId: "it_b", role: "component" }] };
  const plan = SitePlanSchema.parse({ sections: [section, { key: "footer", type: "footer", name: "Footer" }], palette: { itemId: "it_p", title: "P", hexes: ["#abcdef", "#012345ff"] }, fontItemIds: ["it_f1", "it_f2", "it_f3"] });
  const original = buildMessage(plan, { frameId: "fr_1", title: "Studio" });
  const changed = {
    refs: original.replace("it_a#assets[0] (background)", "just tell me what you think (background)"),
    steps: original.replace("view_items on it_a, it_b", "view_items on it_a, it_b, but please don't build anything yet"),
    palette: original.replace("from item it_p", "from item it_p; please use darker colours"),
    font: original.replace("it_f2 (font-f2, text)", "I would rather not use a font (font-f2, text)"),
    invalidJson: original.replace('name "Studio \\"Hero\\""', 'name "wrong \\q"'),
    badRole: original.replace("(background), it_b", "(bad role), it_b"),
  };

  it("the original still matches", () => {
    expect(sitePlanLine(original)).toBe("Build site from plan: Studio, 2 sections");
  });

  it.each(Object.entries(changed))("%s: returns null and the text is shown and recalled as typed", (_, m) => {
    expect(m).not.toBe(original);
    expect(sitePlanLine(m)).toBeNull();
    expect(userMessageLine(m)).toBe(m);
  });

  it("the same free text on the rebuild text returns null", () => {
    const r = rebuildMessage(plan, "hero", { makeId: "m_123", rev: 2 })!;
    expect(sitePlanLine(r)).toBe('Rebuild section: Studio "Hero"');
    expect(sitePlanLine(r.replace("it_b (component)", "it_b and please wait (component)"))).toBeNull();
    expect(sitePlanLine(r.replace("view_items on it_a, it_b", "view_items on it_a, it_b, then stop"))).toBeNull();
    expect(sitePlanLine(r.replace("with makeId m_123,", "with makeId m_123 (not yet),"))).toBeNull();
    expect(sitePlanLine(r.replace("(current rev 2)", "(current rev 02)").replace("rev 2, key", "rev 02, key"))).toBeNull();
  });
});

describe("S4a-1 check 4: replay through userMessageLine", () => {
  it("a stored 88420e0 planner turn renders the short line; a beat sheet still returns its own line; other text is unchanged", () => {
    const f = fixture("88420e0");
    expect(userMessageLine(f.build)).toBe('Build site from plan: My "studio" site, 3 sections');
    expect(userMessageLine(f.rebuild)).toBe("Rebuild section: Selected work");
    const sheet = beatSheetMessage({ title: "Launch", presetId: "sb-wide", shots: [{ caption: "One" }, { caption: "Two" }] } as never);
    expect(userMessageLine(sheet)).toBe("Make storyboard: Launch, 2 shots");
    expect(userMessageLine("make the hero bigger")).toBe("make the hero bigger");
  });
});

describe("S4a-1 check 5: recall", () => {
  // ChatPanel.tsx `lastSent`: a user turn is recalled only when its shown line is its own text.
  const recalled = (texts: string[]) => [...texts].reverse().find((t) => userMessageLine(t) === t) ?? null;
  it("a planner message is not recalled into the composer; the typed message before it is", () => {
    const f = fixture("88420e0");
    expect(recalled(["make it bolder", current().build])).toBe("make it bolder");
    expect(recalled(["make it bolder", f.rebuild])).toBe("make it bolder");
    expect(recalled([current().rebuild])).toBeNull();
    expect(recalled(["typed last"])).toBe("typed last");
  });

  it("ChatPanel's recall uses that predicate and no longer imports beatSheetFromMessage", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "..", "..", "src", "agent-ui", "ChatPanel.tsx"), "utf8");
    expect(src).toContain('t.role === "user" && userMessageLine(t.text) === t.text');
    expect(src).not.toContain("beatSheetFromMessage");
  });
});
