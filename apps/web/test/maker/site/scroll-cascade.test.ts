// @vitest-environment node
/**
 * A site first built static and rebuilt after the plan asks to scroll (the Rebuild action and build_site with source
 * "spec") links the unlayered runtime stylesheet, whose `:where(a) { color: inherit }` beats every layered utility:
 * the hero button label took the section's light text colour on a light button. A scroll rev's styles.css must end with
 * the unlayered colour correction on a full rebuild, a section rebuild (rebuild_site_section) and a text edit
 * (edit_site). Computed styles are checked in headless Chromium in packages/maker/test/site-scroll-cascade.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import type { SitePlan } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "../../agent/server/helpers";

tempStore("site-scroll-cascade");
const { getStore, MakeStore, makePath } = await import("@stash/data");
const { buildSiteRev, editSiteRev, rebuildSectionRev } = await import("@/maker/site/service");
const { writeSitePlan, EMPTY_PLAN } = await import("@/maker/site/plan-store");

const hero = (label: string) =>
  `<section class="bg-[#0E0B0A] text-[#EEEDE8] min-h-[860px]"><div class="rounded-[32px] border border-white/20 p-2"><a href="#cellar" class="block w-full text-center rounded-full bg-[#EEEDE8] text-[#111111] py-4 font-semibold">${label}</a></div></section>`;

const spec = {
  title: "Provenance",
  lang: "en",
  mode: "static" as const,
  palette: ["#0E0B0A", "#EEEDE8", "#111111"],
  fontItemIds: [],
  pages: [{ path: "index", title: "Provenance", sections: [{ key: "onboarding", name: "Onboarding", html: hero("Sure, let's go") }, { key: "cellar", name: "Cellar", html: `<section id="cellar" class="p-8"><h2 class="text-3xl">Cellar</h2></section>` }] }],
};

/** The unlayered correction a scroll rev's styles.css ends with (it comes after the runtime stylesheet on the page). */
const CORRECTED = (css: string) => /:where\(a\) \{ color: revert-layer; \}\nbutton, input, select, textarea \{ font: revert-layer; color: revert-layer; \}/.test(css);
/** Tailwind keeps its layers: the label's colour utility is still inside @layer utilities. */
const LAYERED = (css: string) => /@layer utilities \{[\s\S]*\.text-\\\[\\#111111\\\] \{\n\s+color: #111111;/.test(css);

let makeId = "";
const rev = (r: number, f: string) => readFileSync(join(makePath(makeId, `site/r${r}`).abs, f), "utf8");

beforeAll(() => {
  makeId = new MakeStore(getStore(fixtureScope("c_cascade"))).ensure({ canvasId: "c_cascade", frameId: "f_cascade", makeType: "site", title: "Provenance" }).id;
});

describe("scroll rebuild keeps utility colours over the runtime stylesheet", () => {
  it("rebuilding the stored spec after the plan asks to scroll ends the rebuilt styles.css with the colour correction", async () => {
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "static" } as SitePlan);
    const first = await buildSiteRev(fixtureScope(), makeId, spec);
    expect(first.version.rev).toBe(1);
    expect(rev(1, "index.html")).not.toContain("runtime/scrollcraft.css");
    writeSitePlan(makeId, { ...EMPTY_PLAN, mode: "scroll" } as SitePlan);
    const again = await buildSiteRev(fixtureScope(), makeId, first.state.spec!, { expectRev: 1 });
    expect(again.version.rev).toBe(2);
    expect(rev(2, "index.html")).toContain(`<link rel="stylesheet" href="runtime/scrollcraft.css">\n<link rel="stylesheet" href="styles.css">`);
    expect(CORRECTED(rev(1, "styles.css"))).toBe(false);
    expect(CORRECTED(rev(2, "styles.css"))).toBe(true);
    expect(LAYERED(rev(2, "styles.css"))).toBe(true);
  });

  it("a text edit (edit_site) copies the rebuilt styles.css byte for byte", async () => {
    const stashId = /<a data-stash-id="(s0[0-9a-z]+)"/.exec(rev(2, "index.html"))![1]!;
    const out = await editSiteRev(fixtureScope(), makeId, { rev: 2, edits: [{ op: "text", page: "index", stashId, text: "Open the cellar" }] });
    expect(out.version.rev).toBe(3);
    expect(rev(3, "styles.css")).toBe(rev(2, "styles.css"));
    expect(CORRECTED(rev(3, "styles.css"))).toBe(true);
  });

  it("a section rebuild (rebuild_site_section) of the scroll site keeps the colour correction", async () => {
    const out = await rebuildSectionRev(fixtureScope(), makeId, { rev: 3, key: "onboarding", html: hero("Let's go") });
    expect(out.version.rev).toBe(4);
    expect(rev(4, "index.html")).toContain("runtime/scrollcraft.css");
    expect(CORRECTED(rev(4, "styles.css"))).toBe(true);
    expect(LAYERED(rev(4, "styles.css"))).toBe(true);
  });
});
