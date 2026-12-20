import { describe, expect, it } from "vitest";
import { BrandKitRouteInputSchema, BrandKitSpecSchema } from "../src";
import { bad, ok } from "./_helpers";

// The brand-kit route's input: derive and compose-ad take an optional expectRev, the make's rev the caller read (the
// agent's, from POST /makes), so the route can refuse a write over a make someone saved meanwhile (the #4 review of
// 8b00c76). write keeps its own optional expectRev as before.

const derive = { action: "derive", name: "Ember" };
const compose = { action: "compose-ad", width: 1080, height: 1080, headline: "Hello there" };
const spec = BrandKitSpecSchema.parse({ name: "Ember", palette: [{ name: "Background", hex: "#f5f2ec", role: "background" }, { name: "Text", hex: "#111111", role: "text" }], typefaces: [{ role: "display", family: "Geist", fontItemId: null, weights: [700] }], baseSize: 16, scaleRatio: 1.25, radius: 12, assets: [], voice: [], sourceItemIds: [] });
const write = { action: "write", spec };

describe("BrandKitRouteInputSchema expectRev", () => {
  it.each([["derive", derive], ["compose-ad", compose], ["write", write]] as const)("%s takes a whole-number expectRev, 0 or more, and carries it through", (_name, body) => {
    for (const expectRev of [0, 1, 41, Number.MAX_SAFE_INTEGER]) expect(BrandKitRouteInputSchema.parse({ ...body, expectRev }).expectRev).toBe(expectRev);
  });

  it.each([["derive", derive], ["compose-ad", compose], ["write", write]] as const)("%s without expectRev parses as before, with none", (_name, body) => {
    const parsed = BrandKitRouteInputSchema.parse(body);
    expect(parsed.expectRev).toBeUndefined();
    expect("expectRev" in parsed).toBe(false);
  });

  it.each([["derive", derive], ["compose-ad", compose], ["write", write]] as const)("%s refuses an expectRev that is not a whole number, 0 or more", (_name, body) => {
    for (const expectRev of [-1, 1.5, "0", null, true, Number.MAX_SAFE_INTEGER + 2, Number.POSITIVE_INFINITY]) bad(BrandKitRouteInputSchema, { ...body, expectRev }, `expectRev ${String(expectRev)}`);
  });

  it("keeps the actions strict: another revision key is refused, and compose-ad's persist goes with expectRev", () => {
    for (const body of [derive, compose, write]) bad(BrandKitRouteInputSchema, { ...body, rev: 0 });
    expect(BrandKitRouteInputSchema.parse({ ...compose, persist: false, expectRev: 3 })).toMatchObject({ action: "compose-ad", persist: false, expectRev: 3 });
    ok(BrandKitRouteInputSchema, { ...derive, sourceItemIds: ["it_a"], palette: ["#111111", "#f5f2ec"], expectRev: 0 });
    bad(BrandKitRouteInputSchema, { action: "drop", expectRev: 0 });
  });
});
