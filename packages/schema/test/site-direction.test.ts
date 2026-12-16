/** S4a-2 check 15: build_site's `direction` input (decision 8). SiteSpecSchema does not change. */
import { describe, expect, it } from "vitest";
import { SITE_DIRECTION_PATTERN_MAX, SITE_DIRECTION_REFS_MAX, SITE_DIRECTION_SKIP_MAX, SITE_DIRECTION_TYPE_MAX, SITE_MAKER_TOOL_INPUTS, SiteSpecSchema, SiteStoredSpecSchema } from "../src";

const build = SITE_MAKER_TOOL_INPUTS.build_site;
const pages = [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero", html: "<p>x</p>" }] }];
const direction = {
  refs: [
    { itemId: "it_a", takes: ["palette", "mood"] },
    { itemId: "it_b", skip: "its layout fights the brief" },
  ],
  palette: { source: "derived", from: "it_a" },
  typePair: { display: "Fraunces", body: "Inter" },
  spacing: "airy",
  sections: [{ key: "hero", pattern: "split image hero" }],
};
const input = (d: unknown) => ({ title: "Studio", pages, direction: d });
const ok = (d: unknown) => build.safeParse(input(d)).success;
const issues = (d: unknown) => {
  const r = build.safeParse(input(d));
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
};

describe("S4a-2 check 15: direction schema", () => {
  it("accepts a valid direction, and build_site without one", () => {
    expect(issues(direction)).toEqual([]);
    expect(build.safeParse({ title: "Studio", pages }).success).toBe(true);
    expect(build.parse(input(direction)).direction).toEqual(direction);
  });

  it.each(["refs", "palette", "typePair", "spacing", "sections"])("refuses a direction without %s", (field) => {
    const { [field as keyof typeof direction]: _gone, ...rest } = direction;
    expect(ok(rest)).toBe(false);
    expect(issues(rest).join("\n")).toContain(`direction.${field}`);
  });

  it(`accepts refs up to the transport cap so checkDirection can combine errors, and refuses extreme transport payloads`, () => {
    // Duplicate ids and 501 refs pass transport parsing so build_site's checkDirection reports them alongside other problems.
    expect(ok({ ...direction, refs: [direction.refs[0], { itemId: "it_a", takes: ["type"] }] })).toBe(true);
    const many = Array.from({ length: SITE_DIRECTION_REFS_MAX + 1 }, (_, i) => ({ itemId: `it_${i}`, takes: ["mood"] }));
    expect(ok({ ...direction, refs: many.slice(0, 38), palette: { source: "default" } })).toBe(true);
    expect(ok({ ...direction, refs: many, palette: { source: "default" } })).toBe(true);
    const flood = Array.from({ length: 2001 }, (_, i) => ({ itemId: `it_${i}`, takes: ["mood"] }));
    const over = issues({ ...direction, refs: flood, palette: { source: "default" } }).join("\n");
    expect(over).toContain("2001");
    expect(over).toContain(String(SITE_DIRECTION_REFS_MAX));
  });

  it("refuses a ref with neither takes nor skip, with both, or with an empty or blank skip; transport-caps huge skips", () => {
    const ref = (r: object) => issues({ ...direction, refs: [r], palette: { source: "default" } }).join("\n");
    expect(ref({ itemId: "it_a" })).toMatch(/direction\.refs\.0\.takes: a ref needs takes/);
    expect(ref({ itemId: "it_a", takes: [] })).toMatch(/direction\.refs\.0\.takes: a ref needs takes/);
    expect(ref({ itemId: "it_a", takes: ["mood"], skip: "not needed" })).toMatch(/direction\.refs\.0\.skip: a ref has takes or skip, never both/);
    expect(ref({ itemId: "it_a", skip: "" })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    expect(ref({ itemId: "it_a", skip: "   " })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    // 81-char skip passes transport parsing so checkDirection reports it together with other errors; >200 hits transport cap.
    expect(ref({ itemId: "it_a", skip: "x".repeat(SITE_DIRECTION_SKIP_MAX + 1) })).toBe("");
    const hugeSkip = ref({ itemId: "it_a", skip: "x".repeat(205) });
    expect(hugeSkip).toContain("205");
    expect(hugeSkip).toContain(String(SITE_DIRECTION_SKIP_MAX));
    expect(ref({ itemId: "it_a", skip: "x".repeat(SITE_DIRECTION_SKIP_MAX) })).toBe("");
  });

  it("refuses an unknown takes value and unknown spacing; transport-caps huge typePair and pattern values", () => {
    expect(issues({ ...direction, refs: [{ itemId: "it_a", takes: ["colour"] }] }).join("\n")).toMatch(/direction\.refs\.0\.takes\.0/);
    // 61-char display/body pass transport parsing so checkDirection combines them with other errors; >1000 hits transport cap.
    expect(ok({ ...direction, typePair: { display: "D".repeat(SITE_DIRECTION_TYPE_MAX + 1), body: "Inter" } })).toBe(true);
    expect(ok({ ...direction, typePair: { display: "Fraunces", body: "B".repeat(SITE_DIRECTION_TYPE_MAX + 1) } })).toBe(true);
    const disp = issues({ ...direction, typePair: { display: "D".repeat(1005), body: "Inter" } }).join("\n");
    expect(disp).toMatch(/direction\.typePair\.display/);
    expect(disp).toContain(String(SITE_DIRECTION_TYPE_MAX));
    expect(disp).toContain("1005");
    const body = issues({ ...direction, typePair: { display: "Fraunces", body: "B".repeat(1005) } }).join("\n");
    expect(body).toMatch(/direction\.typePair\.body/);
    expect(body).toContain(String(SITE_DIRECTION_TYPE_MAX));
    expect(body).toContain("1005");
    expect(ok({ ...direction, typePair: { display: "D".repeat(SITE_DIRECTION_TYPE_MAX), body: "Inter" } })).toBe(true);
    expect(issues({ ...direction, spacing: "huge" }).join("\n")).toMatch(/direction\.spacing/);
    expect(ok({ ...direction, palette: { source: "copied" } })).toBe(false);
    // Patterns up to SITE_DIRECTION_PATTERN_MAX pass; extreme transport payloads fail naming the limit and length.
    expect(ok({ ...direction, sections: [{ key: "hero", pattern: "p".repeat(SITE_DIRECTION_PATTERN_MAX) }] })).toBe(true);
    const hugePattern = issues({ ...direction, sections: [{ key: "hero", pattern: "p".repeat(1005) }] }).join("\n");
    expect(hugePattern).toContain("1005");
    expect(hugePattern).toContain(String(SITE_DIRECTION_PATTERN_MAX));
  });

  it("SiteSpecSchema is unchanged: same keys, no direction, and an old stored rev parses", () => {
    expect(Object.keys(SiteSpecSchema.shape).sort()).toEqual(["fontItemIds", "footer", "header", "lang", "mode", "pages", "palette", "title"]);
    const spec = { title: "S", lang: "en", palette: ["#101010", "#FAFAFA80"], fontItemIds: [], pages, mode: "static" };
    expect(SiteSpecSchema.safeParse(spec).success).toBe(true);
    expect(SiteSpecSchema.safeParse({ ...spec, direction }).success).toBe(false);
    // A rev stored before scroll sites (no mode) with a builder anchor, as make.spec holds it.
    const old = { title: "S", palette: [], fontItemIds: [], pages: [{ path: "index", title: "Home", sections: [{ name: "A", html: "<p>x</p>", anchor: "s-a" }] }] };
    expect(SiteStoredSpecSchema.parse(old).mode).toBe("static");
  });
});
