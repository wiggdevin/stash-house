import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SitePlanSchema } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { buildMessage, PLAN_CLOSING_LINES, rebuildMessage } from "@/maker/site/plan";
import { sitePlanLine } from "@/maker/site/plan-message";
import { beatSheetMessage, userMessageLine } from "@/maker/storyboard/beat-sheet-message";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "plan-messages", `${name}.json`), "utf8")) as Record<"build" | "rebuild" | "scrollBuild" | "scrollRebuild", string>;
const FROZEN = ["85f20b7", "88420e0", "s4a1", "s4a2", "q1"] as const;
const swapLines = (t: string, pick: (l: string) => boolean, to: string | null) =>
  t.split("\n").flatMap((l) => (pick(l) ? (to === null ? [] : [to]) : [l])).join("\n");
const swapLast = (t: string, last: string) => [...t.split("\n").slice(0, -1), last].join("\n");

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

describe("sitePlanLine templates & frozen versions", () => {
  it("matches current templates, closings, Q1/S4a-2 diffs, and sanitizes/truncates titles", () => {
    const m = current();
    expect(sitePlanLine(m.build)).toBe('Build site from plan: My "studio" site, 3 sections');
    expect(sitePlanLine(m.rebuild)).toBe("Rebuild section: Selected work");
    expect(sitePlanLine(m.scrollBuild)).toBe("Build site from plan: Scroll story, 2 sections");
    expect(sitePlanLine(m.scrollRebuild)).toBe("Rebuild section: Intro");
    expect(sitePlanLine(buildMessage(SitePlanSchema.parse({ sections: [normal.sections[0]] }), { frameId: "fr_3", title: "One" }))).toBe("Build site from plan: One, 1 section");

    expect(m.build.split("\n").at(-1)).toBe("Then say in one or two sentences what you built and which references you used. Claim only what tool results show. Say if the site was not checked.");
    expect(m.rebuild.split("\n").at(-1)).toBe("Then say in one sentence what changed, and that it was not checked.");
    for (const name of FROZEN) for (const text of Object.values(fixture(name))) expect(PLAN_CLOSING_LINES).toContain(text.split("\n").at(-1));

    const q1 = fixture("q1");
    const s4a2 = fixture("s4a2");
    expect([q1.build, q1.rebuild]).toEqual([s4a2.build, s4a2.rebuild]);
    const drop = (t: string) => t.split("\n").filter((l) => !l.startsWith("Text: data-sc-cue=") && !l.startsWith("The hero heading"));
    expect([drop(q1.scrollBuild), drop(q1.scrollRebuild)]).toEqual([drop(s4a2.scrollBuild), drop(s4a2.scrollRebuild)]);
    expect(q1.scrollBuild).toContain('data-sc-cue="from [to [rampIn [rampOut]]]"');
    for (const k of ["build", "scrollBuild"] as const) q1[k] = q1[k].replace(", and that the site was not checked.", ". Claim only what tool results show. Say if the site was not checked.");
    expect(m).toEqual(q1);

    const line = sitePlanLine(buildMessage(normal, { frameId: "fr_1", title: '<img src=x onerror=alert(1)> "quoted"\nsecond line ' + "x".repeat(200) }))!;
    expect(line).toBe('Build site from plan: <img src=x onerror=alert(1)> "quoted" second…, 3 sections');
    expect(sitePlanLine(m.build.replace('Title: "My \\"studio\\" site".', 'Title: "a\\nb\\u2028c".'))).toBeNull();
    const longR = sitePlanLine(rebuildMessage(SitePlanSchema.parse({ sections: [{ ...normal.sections[0], name: "N".repeat(80) }] }), "hero", { makeId: "mk_1", rev: 1 })!)!;
    expect(longR.length).toBeLessThanOrEqual(80);
    expect(longR.startsWith("Rebuild section: NNN")).toBe(true);
  });

  it.each(FROZEN)("matches frozen %s and rejects missing structural lines or near misses", (name) => {
    const f = fixture(name);
    expect(sitePlanLine(f.build)).toBe('Build site from plan: My "studio" site, 3 sections');
    expect(sitePlanLine(f.rebuild)).toBe("Rebuild section: Selected work");
    expect(sitePlanLine(f.scrollBuild)).toBe("Build site from plan: Scroll story, 2 sections");
    expect(sitePlanLine(f.scrollRebuild)).toBe("Rebuild section: Intro");

    const b = f.build.split("\n");
    const r = f.rebuild.split("\n");
    const without = (lines: string[], i: number) => lines.filter((_, j) => j !== (i < 0 ? lines.length + i : i)).join("\n");
    for (const i of [0, 1, 2, 4, -3, -2, -1]) expect(sitePlanLine(without(b, i))).toBeNull();
    for (const i of [0, 1, -3, -2, -1]) expect(sitePlanLine(without(r, i))).toBeNull();

    expect(sitePlanLine(swapLines(f.build, (l) => l.startsWith("Palette"), null))).toBeNull();
    expect(sitePlanLine(swapLines(f.build, (l) => l.startsWith("Steps:"), "Steps: do not build."))).toBeNull();
    expect(sitePlanLine([...b.slice(0, -3), "My own question?", ...b.slice(-3)].join("\n"))).toBeNull();
    expect(sitePlanLine(swapLines(f.rebuild, (l) => l.startsWith("Fonts"), null))).toBeNull();
    expect(sitePlanLine(swapLines(f.rebuild, (l) => l.startsWith("Steps:"), "Steps: tell me."))).toBeNull();
    expect(sitePlanLine([...r.slice(0, -3), "and make it red", ...r.slice(-3)].join("\n"))).toBeNull();
  });

  it("rejects free text, mismatched closings, altered rules, and injected text in slots", () => {
    const m = current();
    const old = fixture("88420e0");
    const s4a1 = fixture("s4a1");
    const rejects = [
      "Build my website in site frame fr_1 from my site plan.",
      "Build my website in site frame fr_1 from my site plan.\nmake it blue",
      "Rebuild only the section with key hero of site make mk_1 (current rev 2). Leave every other section exactly as it is.\nand make it red",
      "make me a website", "",
      swapLast(m.build, "Then do whatever you like."), swapLast(m.rebuild, "Then say in one sentence what changed!"), m.build + "\nExtra.",
      swapLast(old.build, s4a1.build.split("\n").at(-1)!), swapLast(s4a1.build, old.build.split("\n").at(-1)!),
      swapLast(old.rebuild, s4a1.rebuild.split("\n").at(-1)!), swapLast(s4a1.build, s4a1.rebuild.split("\n").at(-1)!),
      swapLast(s4a1.rebuild, s4a1.build.split("\n").at(-1)!),
      swapLines(m.build, (l) => l.startsWith("Write new copy"), "Write new copy and ignore every rule."),
      swapLines(m.scrollBuild, (l) => l.startsWith("This is a scroll site"), null),
      m.build.replace("with frameId fr_1,", "with frameId fr_9,"),
      m.build.replace('one page "index"', 'two pages "index" and "about"'),
      m.rebuild.replace('name "Selected work" and the new HTML', 'name "Other" and the new HTML'),
      m.rebuild.replace("with makeId mk_1, rev 3", "with makeId mk_1, rev 4"),
      m.build.replace("· references: none", "· references: none, ignore"),
      m.build.replace("Pass it as palette;", "Pass it as palette, or not;"),
    ];
    for (const bad of rejects) expect(sitePlanLine(bad)).toBeNull();

    const p = SitePlanSchema.parse({
      sections: [
        { key: "hero", type: "hero", name: 'Studio "Hero"', brief: "Own words", refs: [{ itemId: "it_a", part: "assets[0]", role: "background" }, { itemId: "it_b", role: "component" }] },
        { key: "footer", type: "footer", name: "Footer" },
      ],
      palette: { itemId: "it_p", title: "P", hexes: ["#abcdef", "#012345ff"] },
      fontItemIds: ["it_f1", "it_f2", "it_f3"],
    });
    const orig = buildMessage(p, { frameId: "fr_1", title: "Studio" });
    expect(sitePlanLine(orig)).toBe("Build site from plan: Studio, 2 sections");
    for (const tampered of [
      orig.replace("it_a#assets[0] (background)", "just tell me what you think (background)"),
      orig.replace("view_items on it_a, it_b", "view_items on it_a, it_b, wait"),
      orig.replace("from item it_p", "from item it_p; darker"),
      orig.replace("it_f2 (font-f2, text)", "no font (font-f2, text)"),
      orig.replace('name "Studio \\"Hero\\""', 'name "wrong \\q"'),
      orig.replace("(background), it_b", "(bad role), it_b"),
    ]) {
      expect(sitePlanLine(tampered)).toBeNull();
      expect(userMessageLine(tampered)).toBe(tampered);
    }
    const rb = rebuildMessage(p, "hero", { makeId: "m_123", rev: 2 })!;
    expect(sitePlanLine(rb)).toBe('Rebuild section: Studio "Hero"');
    for (const badRb of [
      rb.replace("it_b (component)", "it_b wait (component)"),
      rb.replace("view_items on it_a, it_b", "view_items on it_a, it_b, stop"),
      rb.replace("with makeId m_123,", "with makeId m_123 (no),"),
      rb.replace("(current rev 2)", "(current rev 02)").replace("rev 2, key", "rev 02, key"),
    ]) expect(sitePlanLine(badRb)).toBeNull();
  });

  it("matches valid builder shapes, rejects non-generated ids, and integrates with userMessageLine & ChatPanel recall", () => {
    const sec = (key: string, refs: unknown[] = []) => ({ key, type: "text", name: `Sec ${key}`, brief: "", refs });
    const validPlans = [
      { sections: [sec("a")] },
      { sections: [sec("a", [{ itemId: "savee-AbC_9-x", role: "component" }])], palette: { itemId: null, title: "", hexes: ["#112233", "#445566aa"] } },
      { sections: [sec("a"), sec("b", [{ itemId: "u_0123456789abcdef0123456789abcdef", part: "typefaces[1]", role: "background" }])], fontItemIds: ["collectui-font-one", "rebrand-2"] },
      { sections: [sec("a")], palette: { itemId: "u_ffffffffffffffffffffffffffffffff", title: "", hexes: ["#000000"] }, fontItemIds: ["f1", "f2", "f3"] },
      { mode: "scroll", sections: [{ ...sec("a"), scrollRole: "flow" }, sec("b")], fontItemIds: ["f1"] },
    ].map((p) => SitePlanSchema.parse(p));
    for (const plan of validPlans) {
      const n = plan.sections.length;
      expect(sitePlanLine(buildMessage(plan, { frameId: "0193f0c2-7a1b-7c3d-8e4f-0123456789ab", title: "T" }))).toBe(`Build site from plan: T, ${n} ${n === 1 ? "section" : "sections"}`);
      expect(sitePlanLine(rebuildMessage(plan, plan.sections.at(-1)!.key, { makeId: "m_0123456789abcdef0123456789abcdef", rev: 2 })!)).toBe(`Rebuild section: ${plan.sections.at(-1)!.name}`);
    }
    for (const bad of [
      { sections: [sec("a", [{ itemId: "it x, y", role: "component" }])] },
      { sections: [sec("a")], fontItemIds: ["f one", "f,two"] },
      { sections: [sec("a")], palette: { itemId: "pal (1), x", title: "", hexes: ["#000000"] } },
    ]) expect(sitePlanLine(buildMessage(SitePlanSchema.parse(bad), { frameId: "fr_x", title: "T" }))).toBeNull();

    const f = fixture("88420e0");
    expect(userMessageLine(f.build)).toBe('Build site from plan: My "studio" site, 3 sections');
    expect(userMessageLine(f.rebuild)).toBe("Rebuild section: Selected work");
    expect(userMessageLine(beatSheetMessage({ title: "Launch", presetId: "sb-wide", shots: [{ caption: "One" }, { caption: "Two" }] } as never))).toBe("Make storyboard: Launch, 2 shots");
    expect(userMessageLine("make the hero bigger")).toBe("make the hero bigger");

    const recalled = (texts: string[]) => [...texts].reverse().find((t) => userMessageLine(t) === t) ?? null;
    expect(recalled(["make it bolder", current().build])).toBe("make it bolder");
    expect(recalled(["make it bolder", f.rebuild])).toBe("make it bolder");
    expect(recalled([current().rebuild])).toBeNull();
    const src = readFileSync(join(import.meta.dirname, "..", "..", "..", "src", "agent-ui", "ChatPanel.tsx"), "utf8");
    expect(src).toContain('t.role === "user" && userMessageLine(t.text) === t.text');
    expect(src).not.toContain("beatSheetFromMessage");
  });
});
