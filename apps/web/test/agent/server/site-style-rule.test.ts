// @vitest-environment node
/** S3b-3 decision 10: the canvas chat rules for style changes to a built site (class, palette, fonts, media ops). */
import { describe, expect, it } from "vitest";
import { tempStore } from "./helpers";

tempStore("site-style-rule");
const { intentRules } = await import("@/agent-server/runner");

const canvas = { scope: { type: "canvas", canvasId: "c1" }, message: "make the heading bigger", context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } } as never;
const library = { scope: { type: "library" }, message: "hi", context: { surface: "library", selectedNodeIds: [], itemIds: [] } } as never;
const rule = (start: string) => intentRules(canvas).find((l) => l.startsWith(start));

describe("site style rules", () => {
  it("style: read first, style ops not a rebuild, exact stashId, clipped classes, budget and refusals", () => {
    const r = rule("To change a built site's style");
    expect(r).toBeDefined();
    expect(r).toMatch(/style ops \(class, palette, fonts, media\)/);
    expect(r).toMatch(/never a rebuild or a section rewrite/);
    expect(r).toMatch(/read_site page and stashId/);
    expect(r).toMatch(/classesClipped is a fixed 1,024-character cut, so say what you could not change instead of reading again/);
    expect(r).toMatch(/no_effect.*class_conflict.*bad_value, follow change_site's guidance for that op/);
    expect(r).toMatch(/On needs_rebuild, tell the user a rebuild from the stored description is needed; never rebuild for a targeted request/);
  });

  it("size: every base and responsive size in one op unless one breakpoint is named; never claim with unknown or clipped sizes", () => {
    const r = rule("Bigger or smaller");
    expect(r).toMatch(/every size utility of that kind on the element in the same class op, the base one and each responsive one/);
    expect(r).toMatch(/same variant prefix/);
    expect(r).toMatch(/Tailwind is mobile-first.*for phones only add a max-sm: token \(max-sm:text-4xl\)/);
    expect(r).toMatch(/Never say a size changed when any size on the element is unknown to you or its classes are clipped/);
  });

  it("palette from a reference: items[].colors, the complete theme.colors in one recolor, no identity, named tokens, light and dark, never apply_palette", () => {
    const r = rule("A palette taken from a reference");
    expect(r).toMatch(/get_selection items\[\]\.colors/);
    expect(r).toMatch(/complete read_site theme\.colors, in one palette op recolor list/);
    expect(r).toMatch(/never map a colour to itself or an unverified one\); when classes use slots \(bg-p1\), set colors in the same palette op, keeping slot order and every used slot/);
    expect(r).toMatch(/When theme\.truncated is true or a section you need reads truncated, write nothing and report what you could not see/);
    expect(r).toMatch(/keep light colours light and dark colours dark/);
    expect(r).toMatch(/theme\.named lists/);
    expect(r).toMatch(/in the same change_site call/);
    expect(r).toMatch(/Never use apply_palette on a built site/);
  });

  it("fonts and images", () => {
    expect(rule("Fonts on a built site")).toMatch(/search_library \(kind font-family\).*fonts op.*class ops.*same change_site call\. An explicit font-serif or font-mono on a target \(any variant\) keeps that stack: replace it too/);
    const img = rule("Images on a built site");
    expect(img).toMatch(/only fitting, rights-appropriate library or user-store items/);
    expect(img).toMatch(/never a remote URL/);
    expect(img).toMatch(/A media op only swaps the source of an image that is already there/);
    expect(img).toMatch(/To add an image where there is none, or to change the layout around one .* one section op rebuilt from a complete detail read of that section, keeping its other copy, links and alt text/);
    expect(img).toMatch(/if the read is truncated, read narrower first; if it is still truncated or anything is clipped, say so instead/);
    expect(img).toMatch(/If no fitting image exists, still make the layout change the user asked for and report the image as blocked; never pass off a placeholder/);
  });

  it("the build image rule is unchanged, and a library chat has no style rules", () => {
    expect(intentRules(canvas)).toContain(
      "When a build needs images, use fitting items from the inspiration or the library (search_library finds them; items it returns may go into a site on any canvas) before falling back to gradients or flat colour, and say in your reply which you used.",
    );
    expect(intentRules(library).some((l) => /^(To change a built site's style|Bigger or smaller|A palette taken|Fonts on a built|Images on a built)/.test(l))).toBe(false);
  });
});
