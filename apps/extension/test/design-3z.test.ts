// 3z WARN 14: the Saver says why. The hover pill's failure names a next step and carries the reason; the panel's
// hover setting says it only works on secure pages; a recent save with no cover says "No preview". Node strips the
// types; the panel and the content script need chrome.* and a DOM, so their parts are checked from the source.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as logic from "../src/hover-logic.ts";

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const panel = read("../src/panel/panel.ts");
const css = read("../src/panel/panel.css");
const hover = read("../src/hover.ts");

test("a failed hover save names the next step and keeps the worker's reason (3z WARN 14)", () => {
  const hoverFailure = (logic as Record<string, unknown>).hoverFailure as undefined | ((r: unknown) => { label: string; reason: string; aria: string });
  assert.equal(typeof hoverFailure, "function");
  const f = hoverFailure!({ ok: false, error: "Not paired with Stash House." });
  assert.equal(f.label, "Failed · Try the side panel");
  assert.equal(f.reason, "Not paired with Stash House.");
  assert.equal(f.aria, "Stash failed: Not paired with Stash House. Try the side panel.");
  const blank = hoverFailure!(undefined);
  assert.equal(blank.reason, "The stash did not reach Stash House.");
  assert.match(blank.aria, /^Stash failed: The stash did not reach Stash House\. Try the side panel\.$/);
  // The pill shows it: the label, a tooltip and the accessible name, wide enough for the words, held longer.
  assert.match(hover, /label\.textContent = f\.label;/);
  assert.match(hover, /btn\.title = f\.reason;/);
  assert.match(hover, /btn\.setAttribute\("aria-label", f\.aria\);/);
  assert.match(hover, /button\[data-state="error"\] \{[^}]*width: auto;/);
  assert.match(hover, /=== "error" \? 3200 : STASHED_MS/);
  // A new hover starts clean.
  assert.match(hover, /btn\.removeAttribute\("title"\);[\s\S]*?nextWord[\s\S]*?"stash"[\s\S]*?say\(nextWord\);/);
  assert.match(hover, /w === "stash" \? "Stash to Stash House"/);
});

test("the hover setting says it works on secure (HTTPS) pages (3z WARN 14)", () => {
  assert.match(panel, /"Show Stash on images and videos on https pages"/);
  assert.doesNotMatch(panel, /as you browse/);
});

test("a recent save with no cover, or a failed cover, says No preview (3z WARN 14)", () => {
  const fn = /function recentThumbView[\s\S]*?\n}/.exec(panel)?.[0] ?? "";
  assert.match(fn, /!r\.cover \|\| thumb === ""/);
  assert.match(fn, /"No preview"/);
  assert.match(css, /\.recent \.thumb \.none \{[^}]*font-size: 9px;/);
});

test("the wider failure pill is placed by its own width, so it stays on screen (3z WARN 14)", () => {
  // An image at the right edge: a 200 px pill must end 4 px inside a 1280 px viewport, not at 72 px from the edge.
  const p = logic.placeButton({ left: 1250, top: 100, width: 400, height: 400 }, 1280, 800, 200 as never);
  assert.equal(p.x, 1280 - 200 - 4);
  assert.match(hover, /placeButton\(target\.getBoundingClientRect\(\), innerWidth, innerHeight, btn\.offsetWidth\)/);
});
