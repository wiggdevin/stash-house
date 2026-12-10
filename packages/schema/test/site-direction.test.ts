/** S4a-2 check 15: build_site's `direction` input (decision 8). SiteSpecSchema does not change. */
import { describe, expect, it } from "vitest";
import { SITE_MAKER_TOOL_INPUTS, SiteSpecSchema, SiteStoredSpecSchema } from "../src";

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

  it("refuses duplicate ids and more than 20 refs", () => {
    expect(issues({ ...direction, refs: [direction.refs[0], { itemId: "it_a", takes: ["type"] }] }).join("\n")).toMatch(/direction\.refs: every refs\[\]\.itemId must be unique/);
    const many = Array.from({ length: 21 }, (_, i) => ({ itemId: `it_${i}`, takes: ["mood"] }));
    expect(ok({ ...direction, refs: many })).toBe(false);
    expect(ok({ ...direction, refs: many.slice(0, 20), palette: { source: "default" } })).toBe(true);
  });

  it("refuses a ref with neither takes nor skip, with both, or with an empty or blank skip", () => {
    const ref = (r: object) => issues({ ...direction, refs: [r], palette: { source: "default" } }).join("\n");
    expect(ref({ itemId: "it_a" })).toMatch(/direction\.refs\.0\.takes: a ref needs takes/);
    expect(ref({ itemId: "it_a", takes: [] })).toMatch(/direction\.refs\.0\.takes: a ref needs takes/);
    expect(ref({ itemId: "it_a", takes: ["mood"], skip: "not needed" })).toMatch(/direction\.refs\.0\.skip: a ref has takes or skip, never both/);
    expect(ref({ itemId: "it_a", skip: "" })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    expect(ref({ itemId: "it_a", skip: "   " })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    expect(ref({ itemId: "it_a", skip: "x".repeat(81) })).toMatch(/direction\.refs\.0\.skip: skip needs a reason/);
    expect(ref({ itemId: "it_a", skip: "x".repeat(80) })).toBe("");
  });

  it("refuses an unknown takes value, a typePair part over 60 characters and an unknown spacing", () => {
    expect(issues({ ...direction, refs: [{ itemId: "it_a", takes: ["colour"] }] }).join("\n")).toMatch(/direction\.refs\.0\.takes\.0/);
    expect(issues({ ...direction, typePair: { display: "D".repeat(61), body: "Inter" } }).join("\n")).toMatch(/direction\.typePair\.display/);
    expect(issues({ ...direction, typePair: { display: "Fraunces", body: "B".repeat(61) } }).join("\n")).toMatch(/direction\.typePair\.body/);
    expect(ok({ ...direction, typePair: { display: "D".repeat(60), body: "Inter" } })).toBe(true);
    expect(issues({ ...direction, spacing: "huge" }).join("\n")).toMatch(/direction\.spacing/);
    expect(ok({ ...direction, palette: { source: "copied" } })).toBe(false);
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
