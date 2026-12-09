/**
 * Dock intent decision 5 (brief 2026-12-08): a refused scroll attribute is repairable. The warning names the attribute
 * and its allowed values, so the agent can retry once with a valid one. The four effects a real run lost: count-up
 * numbers, delayed hero reveals, staggered lists (valid with the right values) and ticker movement (unsupported).
 */
import { describe, expect, it } from "vitest";
import { SCROLL_ALLOWED_ATTRS } from "@stash/schema";
import { sanitizeFragment } from "../src/site/sanitize";
import { scrollAttrRefusal, scrollAttrStatic, STAGGER_NEEDS_IN } from "../src/site/scroll-hints";

let n = 0;
const opts = { nextId: () => `s1${(n++).toString(36).padStart(3, "0")}`, pages: new Set(["index"]), media: () => "media/a.jpg", scroll: true };
const warn = (html: string) => sanitizeFragment(html, opts).warnings;

describe("refused scroll attributes say how to fix them", () => {
  it("count-up: a single number names data-sc-count and its rule (two numbers, from and to)", () => {
    const [w] = warn(`<p data-sc-count="120">120</p>`);
    expect(w).toContain(`data-sc-count="120"`);
    expect(w).toMatch(/2 numbers/);
    expect(w).toMatch(/e\.g\. "0 [\d,]+"/);
  });

  it("stagger: a value with a unit names data-sc-stagger and its range in ms", () => {
    const [w] = warn(`<ul data-sc-in data-sc-stagger="120ms"><li>a</li></ul>`);
    expect(w).toContain("data-sc-stagger");
    expect(w).toMatch(/number from 0 to 2000/);
    expect(w).toMatch(/ms/);
  });

  it("an enum lists its allowed values", () => {
    const [w] = warn(`<h1 data-sc-reveal="fade">a</h1>`);
    expect(w).toMatch(/one of up, down, left, right, iris/);
  });

  it("delayed hero reveal: an unknown delay attribute points at data-sc-cue and data-sc-reveal-at", () => {
    const [w] = warn(`<h1 data-sc-reveal="up" data-sc-delay="400">a</h1>`);
    expect(w).toContain("data-sc-delay");
    expect(w).toMatch(/data-sc-cue/);
    expect(w).toMatch(/data-sc-reveal-at/);
  });

  it("the attributes the runtime reads are allowed (audit F3): reveal-at, count-at, rise, a 4-number cue, comma counts", () => {
    expect(
      warn(
        `<section data-sc-act="scrub" data-sc-span="2"><div data-sc-stage class="sc-stage"><h1 data-sc-reveal="up" data-sc-reveal-at="0.3 0.7">Hi</h1><p data-sc-cue="0.1 0.6 0.2 0.2" data-sc-rise="2">a</p><p data-sc-count="0 3,500" data-sc-count-at="0.2 0.6">3,500</p></div></section>`,
      ),
    ).toEqual([]);
  });

  it("stagger without data-sc-in on the same element is removed with the fix (its children would stay hidden)", () => {
    const r = sanitizeFragment(`<ul data-sc-stagger="60"><li>a</li></ul>`, opts);
    expect(r.html).not.toContain("data-sc-stagger");
    expect(r.warnings).toHaveLength(1);
    expect(r.warnings[0]).toMatch(/data-sc-stagger/);
    expect(r.warnings[0]).toMatch(/data-sc-in on the same element/);
  });

  it("a static site reports every data-sc-* it removes and says to use scroll mode", () => {
    const r = sanitizeFragment(`<div data-sc-in><p data-sc-count="0 40">40</p></div>`, { ...opts, scroll: false });
    expect(r.html).not.toMatch(/data-sc-/);
    expect(r.warnings).toHaveLength(2);
    for (const w of r.warnings) expect(w).toMatch(/mode "scroll"/);
  });

  it("ticker: says it is unsupported and offers the pan act instead", () => {
    const [w] = warn(`<div data-sc-ticker>news</div>`);
    expect(w).toMatch(/ticker/i);
    expect(w).toMatch(/not supported/);
    expect(w).toMatch(/data-sc-act="pan"/);
  });

  it("any other unknown attribute lists the allowed attributes", () => {
    const [w] = warn(`<div data-sc-wobble="1">x</div>`);
    expect(w).toMatch(/allowed: data-sc-\{act,.*stagger/);
  });

  it("every warning fits the 300-character cap with room for a section name", () => {
    const all = warn(`<div data-sc-wobble="1" data-sc-delay="400" data-sc-ticker data-sc-count="120" data-sc-cue="0 2 3 4" data-sc-stagger="120ms" data-sc-reveal="fade">x</div>`);
    expect(all).toHaveLength(7);
    for (const w of all) expect(w.length, w).toBeLessThanOrEqual(220);
  });

  // Neon review WARN 5: build.ts prepends the section name (up to 82 characters), service.ts cuts at 300.
  it("every branch stays within 218 characters in the worst case (long names, long values)", () => {
    const longValue = "v".repeat(200);
    const names = [
      ...Object.keys(SCROLL_ALLOWED_ATTRS),
      "data-sc-delay",
      "data-sc-delay-" + "x".repeat(200),
      "data-sc-ticker-" + "x".repeat(200),
      "data-sc-wobble",
      "data-sc-" + "w".repeat(200),
    ];
    for (const name of names) {
      for (const value of ["", "1", longValue, ` ${longValue} `]) {
        const w = scrollAttrRefusal(name, value);
        expect(w.length, `${name.slice(0, 30)} = ${value.length}: ${w}`).toBeLessThanOrEqual(218);
      }
      expect(scrollAttrStatic(name).length).toBeLessThanOrEqual(218);
    }
    expect(STAGGER_NEEDS_IN.length).toBeLessThanOrEqual(218);
  });

  it("the valid forms of the four effects pass with no warning", () => {
    expect(
      warn(
        `<section data-sc-act="pan" data-sc-pan="3"><h1 data-sc-reveal="up" data-sc-cue="0.3">Hi</h1><p data-sc-count="0 4200" data-sc-count-ms="1200">4200</p><ul data-sc-in data-sc-stagger="120"><li>a</li><li>b</li></ul></section>`,
      ),
    ).toEqual([]);
  });
});
