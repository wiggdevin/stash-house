/**
 * S4a-1 decisions 2 and 4 (done checks 1 and 7): the visual-only form pattern survives the cleaner as an inert block,
 * and placeholderHits finds placeholder text in text nodes and in alt, title and aria-label, never in class or href.
 */
import { describe, expect, it } from "vitest";
import { newPlaceholderHits, placeholderHits, sanitizeFragment } from "../src/site";

const opts = () => {
  let n = 0;
  return { nextId: () => `s0${(n++).toString(36).padStart(3, "0")}`, pages: new Set(["index"]), media: () => null, scroll: false };
};

// The exact snippet of decision 4.
const FORM = `<div role="group" aria-label="Join the list (form preview, not connected)" class="max-w-md space-y-3">
  <p class="text-sm opacity-80">Form preview: not connected yet.</p>
  <span class="block text-sm font-medium">Email</span>
  <div class="flex h-11 items-center rounded-md border px-3 opacity-70"><span>Your email</span></div>
  <button class="h-11 rounded-md bg-p1 px-5 text-p3">Join the list</button>
</div>`;

describe("S4a-1 check 1: the inert form survives", () => {
  it("keeps role, the full aria-label, the marker line and a type=button button, with no warnings", () => {
    const r = sanitizeFragment(FORM, opts());
    expect(r.warnings).toEqual([]);
    expect(r.html).toContain('role="group"');
    expect(r.html).toContain('aria-label="Join the list (form preview, not connected)"');
    expect(r.html).toContain("Form preview: not connected yet.");
    expect(r.html).toMatch(/<button[^>]*\stype="button"[^>]*>Join the list<\/button>/);
    expect(r.html).not.toMatch(/<form|<input|mailto:/);
  });
});

describe("S4a-1 check 7: placeholderHits", () => {
  it.each([
    ["<h1>[Studio name]</h1>", ["[Studio name]"]],
    ["<p>Write to [contact@email] today</p>", ["[contact@email]"]],
    ["<p>Hello {{name}}</p>", ["{{name}}"]],
    ["<p>Lorem ipsum dolor sit amet</p>", ["Lorem ipsum"]],
    ["<p>LOREM IPSUM</p>", ["LOREM IPSUM"]],
    ["<h2>[Название]</h2>", ["[Название]"]],
    ['<img src="stash:it_1" alt="[Hero photo]">', ["[Hero photo]"]],
    ['<a href="index" title="[Link title]">Home</a>', ["[Link title]"]],
    ['<div role="group" aria-label="[Form name]"><p>Ok</p></div>', ["[Form name]"]],
  ])("hit: %s", (html, hits) => {
    expect(placeholderHits(html)).toEqual(hits);
  });

  it.each([
    ["<p>See note [1] below</p>"],
    ['<div class="w-[320px] bg-[#ffffff] grid-cols-[1fr_2fr]"><p>Fine</p></div>'],
    ["<p>$49 / month</p>"],
    ["<p>€12,50</p>"],
    ['<a href="#anchor-x">Jump</a>'],
    ['<a href="https://example.com/[path]">Link</a>'],
    ['<img src="stash:it_1#assets[0]" alt="A real photo">'],
    ["<p>「東京」の店舗で</p>"],
    ["<p>[x]</p>"],
    ["<script>document.querySelector('[data-sc-act]')</script><style>[data-x]{color:red}</style><p>Ok</p>"],
  ])("no hit: %s", (html) => {
    expect(placeholderHits(html)).toEqual([]);
  });

  it("a whole page document is scanned in its body text, never its script or style", () => {
    const page = `<!doctype html><html><head><title>Site</title><style>[data-sc-act]{x:1}</style></head><body><p>[Brand name]</p><script>const a = "[Not a hit]";</script></body></html>`;
    expect(placeholderHits(page)).toEqual(["[Brand name]"]);
  });

  it("30 bracket runs give 20 hits, each at most 40 characters", () => {
    const html = Array.from({ length: 30 }, (_, i) => `<p>[Placeholder number ${i} ${"x".repeat(35)}]</p>`).join("");
    const hits = placeholderHits(html);
    expect(hits).toHaveLength(20);
    for (const h of hits) expect(h.length).toBeLessThanOrEqual(40);
    expect(hits[0]!.startsWith("[Placeholder number 0 ")).toBe(true);
  });

  it("newPlaceholderHits counts every new hit and returns at most 20 samples", () => {
    const html = Array.from({ length: 30 }, (_, i) => `<p>{{field${i}}}</p>`).join("");
    const r = newPlaceholderHits(html, null);
    expect(r.count).toBe(30);
    expect(r.samples).toHaveLength(20);
    expect(newPlaceholderHits(html, html)).toEqual({ count: 0, samples: [] });
  });

  it("W2: newPlaceholderHits compares full runs, so a shared 40-character start is still new", () => {
    const stem = `[${"a".repeat(45)}`;
    const r = newPlaceholderHits(`<p>${stem} new]</p>`, `<p>${stem} old]</p>`);
    expect(r).toEqual({ count: 1, samples: [stem.slice(0, 40)] });
    // Counted per text: a second copy of an old run is new.
    expect(newPlaceholderHits(`<p>[Old name]</p><p>[Old name]</p>`, `<p>[Old name]</p>`).count).toBe(1);
  });
});
