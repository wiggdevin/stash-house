/**
 * How to fix a refused scroll attribute (dock intent decision 5, brief 2026-12-08). The sanitizer's warning reaches the
 * agent in the build_site result, so it names the attribute, the value it got and the allowed values, and the agent can
 * retry once with a valid one. Effects with no attribute say they are unsupported and what to use instead. Each warning
 * stays under 220 characters: the site service clips warnings at 300, after a section-name prefix.
 */
import { SCROLL_ALLOWED_ATTRS, type ScrollAttrName, type ScrollAttrRule } from "@stash/schema";

const EXAMPLES: Partial<Record<ScrollAttrName, string>> = {
  "data-sc-count": "0 3,500",
  "data-sc-count-ms": "1200",
  "data-sc-stagger": "120",
  "data-sc-cue": "0.2 0.8",
  "data-sc-reveal-at": "0.3 0.7",
  "data-sc-count-at": "0.2 0.6",
  "data-sc-rise": "2",
  "data-sc-span": "2",
  "data-sc-pan": "0",
  "data-sc-parallax": "0.4",
  "data-sc-dwell": "0.5",
};

const UNITS: Partial<Record<ScrollAttrName, string>> = { "data-sc-count-ms": " (ms, no unit)", "data-sc-stagger": " (ms, no unit)" };

/** Effects agents reach for that have no scroll attribute: the hint names the supported way, or says there is none. */
const UNSUPPORTED: { test: RegExp; hint: string }[] = [
  {
    test: /^data-sc-(delay|reveal-delay|wait|after)/,
    hint: 'no delay attribute; inside a scroll act reveal later with data-sc-cue="0.3 0.8" or data-sc-reveal-at="0.3 0.7" (0..1 of the act)',
  },
  { test: /^data-sc-(ticker|marquee|loop|scroll-x)/, hint: 'ticker movement is not supported; use data-sc-act="pan" + data-sc-pan=0..10 to move a row with the scroll' },
];

function rule(r: ScrollAttrRule): string {
  switch (r.kind) {
    case "flag":
      return "a flag with no value";
    case "enum":
      return `one of ${r.values.join(", ")}`;
    case "number":
      return `a number from ${r.min} to ${r.max}`;
    case "numbers":
      return `${r.minCount === r.maxCount ? r.minCount : `${r.minCount} to ${r.maxCount}`} numbers from ${r.min} to ${r.max}${r.commas ? " (commas allowed)" : ""}`;
    case "hex":
      return "a #rrggbb colour";
  }
}

/** The rule of one allowed attribute in words, e.g. `a number from 0 to 2000 (ms, no unit), e.g. "120"`. */
export function scrollAttrRuleText(name: ScrollAttrName): string {
  const ex = EXAMPLES[name];
  return `${rule(SCROLL_ALLOWED_ATTRS[name])}${UNITS[name] ?? ""}${ex ? `, e.g. "${ex}"` : ""}`;
}

/** A stagger on an element that does not reveal itself: the runtime never staggers it and its children stay hidden. */
export const STAGGER_NEEDS_IN = 'removed data-sc-stagger: it needs data-sc-in on the same element, e.g. <ul data-sc-in data-sc-stagger="60">; its children need nothing';

/** The warning for a scroll attribute in a static site: none is kept, so the agent learns why the effect is gone. */
export function scrollAttrStatic(name: string): string {
  return `removed ${name.slice(0, 40)}: scroll attributes work only in a scroll site; build with mode "scroll"`;
}

/**
 * The warning for a refused scroll attribute: what was removed and how to make it valid. Name and value are cut so
 * every branch stays within 218 characters: build.ts puts the section name (up to 82) in front and service.ts keeps
 * 300 (Neon review WARN 5).
 */
export function scrollAttrRefusal(name: string, value: string): string {
  const v = value.trim();
  const n = name.slice(0, 28);
  const shown = v === "" ? n : `${n}="${v.slice(0, 18)}"`;
  const head = `removed ${shown} (not allowed)`;
  if (Object.hasOwn(SCROLL_ALLOWED_ATTRS, name)) return `${head}: ${name} takes ${scrollAttrRuleText(name as ScrollAttrName)}`;
  const known = UNSUPPORTED.find((u) => u.test.test(name));
  if (known) return `${head}: ${known.hint}`;
  return `removed ${n} (not allowed): allowed: data-sc-{${Object.keys(SCROLL_ALLOWED_ATTRS).map((k) => k.slice(8)).join(",")}}`;
}
