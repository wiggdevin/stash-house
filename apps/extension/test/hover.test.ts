// Hover Save button (slice 2F): eligibility, placement, spring, the content-script message guard, registration rules.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { asHoverSave, eligible, enterAnimation, exitAnimation, HOVER_BTN, HOVER_ORIGINS, placeButton, reconcile, springEasing } from "../src/hover-logic.ts";

// Capture 2: the minimum is 48 px on the shorter side (was 160 × 160).
test("only media of at least 48 × 48 that is on screen qualifies", () => {
  assert.equal(eligible({ left: 0, top: 0, width: 48, height: 48 }, 1280, 800), true);
  assert.equal(eligible({ left: 0, top: 0, width: 47, height: 400 }, 1280, 800), false);
  assert.equal(eligible({ left: 0, top: 900, width: 400, height: 400 }, 1280, 800), false, "below the fold");
});

test("the button sits inside the image's top-left corner and stays on screen", () => {
  assert.deepEqual(placeButton({ left: 100, top: 50, width: 400, height: 300 }, 1280, 800), { x: 110, y: 60 });
  assert.deepEqual(placeButton({ left: -50, top: -200, width: 400, height: 600 }, 1280, 800), { x: 10, y: 10 }, "partly scrolled off");
  const p = placeButton({ left: 1250, top: 790, width: 400, height: 400 }, 1280, 800);
  assert.ok(p.x + HOVER_BTN.w <= 1280 && p.y + HOVER_BTN.h <= 800);
});

test("the spring is quick, ends exactly at 1 and overshoots a little", () => {
  const s = springEasing();
  assert.ok(s.duration >= 150 && s.duration <= 450, `settles in ${s.duration} ms`);
  const v = s.easing.slice(7, -1).split(", ").map(Number);
  assert.equal(v[0], 0);
  assert.equal(v.at(-1), 1);
  const peak = Math.max(...v);
  assert.ok(peak > 1 && peak < 1.05, `overshoot ${peak}`);
});

test("reduced motion: opacity only, no transform; full motion: scale and rise; exit keeps the button hidden", () => {
  for (const k of enterAnimation(true).keyframes) assert.equal("transform" in k, false);
  assert.match(String(enterAnimation(false).keyframes[0]!.transform), /scale\(0\.9\)/);
  assert.equal(enterAnimation(false).options.fill, "backwards", "a finished spring does not pin the placement");
  assert.equal(exitAnimation(false).options.fill, "forwards");
  for (const k of exitAnimation(true).keyframes) assert.equal("transform" in k, false);
});

test("content-script messages: only a hover-save with an http(s) media address; page facts are not taken from it", () => {
  const ok = asHoverSave({ type: "hover-save", url: "https://cdn.example.com/a.jpg", kind: "image", alt: "x".repeat(900), w: 800, h: 600, pageUrl: "https://evil.example" });
  assert.deepEqual(ok && Object.keys(ok).sort(), ["alt", "h", "kind", "type", "url", "w"]);
  assert.equal(ok!.alt.length, 500);
  assert.equal(asHoverSave({ type: "hover-save", url: "javascript:alert(1)" }), null);
  assert.equal(asHoverSave({ type: "save", url: "https://a.example/a.png" }), null);
  assert.equal(asHoverSave({ type: "hover-save", url: "https://a.example/" + "a".repeat(3000) }), null);
  assert.equal(asHoverSave({ type: "hover-save", url: "https://a.example/a.png", w: -1, h: 1.5 })!.w, 0);
});

test("registration follows the setting", () => {
  assert.equal(reconcile(true, false), "register");
  assert.equal(reconcile(false, true), "unregister");
  assert.equal(reconcile(false, false), "none");
  assert.equal(reconcile(true, true), "none");
  assert.deepEqual(HOVER_ORIGINS, ["https://*/*"], "live fix 1: https only, so removing it never covers the loopback app");
});

const hover = readFileSync(new URL("../src/hover.ts", import.meta.url), "utf8");
const sw = readFileSync(new URL("../src/sw.ts", import.meta.url), "utf8");
const panel = readFileSync(new URL("../src/panel/panel.ts", import.meta.url), "utf8");
test("content script: closed shadow root, fixed 0 × 0 host moved by transform, trusted clicks only, full teardown", () => {
  assert.match(hover, /attachShadow\(\{ mode: "closed" \}\)/);
  assert.match(hover, /all: initial !important; position: fixed !important;[^"]*width: 0 !important; height: 0 !important/);
  assert.match(hover, /btn\.style\.transform = `translate\(/);
  assert.doesNotMatch(hover, /style\.(left|top|width|height|margin)\s*=/, "nothing that lays out");
  assert.match(hover, /if \(!e\.isTrusted \|\| !target/);
  assert.match(hover, /stash-hover-teardown/);
  for (const t of ["pointerover", "pointerout", "scroll", "resize"]) assert.match(hover, new RegExp(`removeEventListener\\("${t}"`));
});
test("worker: content messages get only the narrow list; page address and title come from the sender tab", () => {
  assert.match(sw, /sender\.tab && !sender\.url\?\.startsWith\(`chrome-extension:/);
  assert.match(sw, /pageUrl: tab\.url, pageTitle: tab\.title \?\? "", boardId: s\.defaultBoardId \?\? undefined, method: "hover"/);
  assert.match(sw, /if \(!\(await hoverWanted\(\)\)\) throw new Error\("Hover stashing is off"\)/);
  // Fix 2 item 4: Unpair and a 401 on status share forgetPairing, which reconciles the registration.
  assert.match(sw, /case "unpair":[\s\S]*?forgetPairing\(s\)/, "unpair forgets through forgetPairing");
  assert.match(sw, /async function forgetPairing[\s\S]*?reconcileHover\(\)/, "unpair removes the content script");
  assert.match(sw, /onStartup\.addListener\(\(\) => void reconcileHover/);
});
test("panel: the permission prompt is asked in the click, before any await", () => {
  const body = /function hoverView[\s\S]*?\n}\n/.exec(panel)![0];
  const ask = body.indexOf("chrome.permissions.request");
  assert.ok(ask > 0);
  assert.equal(body.slice(body.indexOf("onclick"), ask).includes("await"), false);
});
