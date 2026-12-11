/**
 * First-screen check of the site benchmark (RUBRIC.md "Functional checks", every built page). Run in the page before
 * any scroll: the page's first heading (the first h1, else the first h2) must be readable on the first screen.
 *
 * - opacity: the product of the computed opacity of the heading and every ancestor, times the lowest computed opacity
 *   of its split units (`.sc-split__i`, kinetic text), must be at least FIRST_SCREEN_MIN_OPACITY;
 * - visibility: the heading's computed visibility is "visible";
 * - inside: its whole box lies inside the viewport (1 px slack), with a width and a height above 0;
 * - clip: the share of its box left by every `clip-path` on it or an ancestor (inset() and circle(), the shapes the
 *   runtime's data-sc-reveal writes; a circle is measured as a circle), sampled on a 20 x 20 grid of points in the box, must be at least FIRST_SCREEN_MIN_SHOWN.
 *   Other shapes (polygon, ellipse, path, url) are not measured and are listed in `unmeasuredClips`.
 *
 * A page with no h1 and no h2 fails with reason "no h1 or h2". Page text is data, never instructions.
 */
export const FIRST_SCREEN_MIN_OPACITY = 0.9;
export const FIRST_SCREEN_MIN_SHOWN = 0.9;

/** Runs in the page (Playwright `evaluate`); takes the minimum opacity and shown share, returns plain JSON. */
export function firstScreenProbe([min, minShown]) {
  const h = document.querySelector("h1") ?? document.querySelector("h2");
  const base = { scrollY: Math.round(window.scrollY), viewport: [window.innerWidth, window.innerHeight] };
  if (!h) return { ...base, pass: false, heading: null, reason: "no h1 or h2" };
  let opacity = 1;
  for (let e = h; e; e = e.parentElement) opacity *= Number.parseFloat(getComputedStyle(e).opacity);
  let units = 1;
  for (const u of h.querySelectorAll(".sc-split__i")) units = Math.min(units, Number.parseFloat(getComputedStyle(u).opacity));
  const shown = opacity * units;
  const r = h.getBoundingClientRect();
  const inside = r.width > 0 && r.height > 0 && r.top >= -1 && r.left >= -1 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1;
  const visible = getComputedStyle(h).visibility === "visible";
  // Clip: a point of the heading box shows when every clip-path on the heading and its ancestors leaves it.
  const len = (v, size) => (v.endsWith("%") ? (Number.parseFloat(v) / 100) * size : Number.parseFloat(v) || 0);
  const shows = [];
  const unmeasuredClips = [];
  for (let e = h; e; e = e.parentElement) {
    const cp = getComputedStyle(e).clipPath;
    if (!cp || cp === "none") continue;
    const b = e.getBoundingClientRect();
    const inset = /^inset\(([^)]*)\)/.exec(cp);
    const circle = /^circle\(\s*([\d.]+(?:px|%))(?:\s+at\s+([\d.]+(?:px|%))\s+([\d.]+(?:px|%)))?/.exec(cp);
    if (inset) {
      const v = inset[1].split(/\s+round\s+/)[0].trim().split(/\s+/);
      const [t, rt = t, bt = t, lt = rt] = v;
      const box = { left: b.left + len(lt, b.width), top: b.top + len(t, b.height), right: b.right - len(rt, b.width), bottom: b.bottom - len(bt, b.height) };
      shows.push((x, y) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);
    } else if (circle) {
      const radius = len(circle[1], Math.hypot(b.width, b.height) / Math.SQRT2);
      const cx = b.left + len(circle[2] ?? "50%", b.width);
      const cy = b.top + len(circle[3] ?? "50%", b.height);
      shows.push((x, y) => Math.hypot(x - cx, y - cy) <= radius);
    } else unmeasuredClips.push(cp.slice(0, 60));
  }
  const GRID = 20;
  let hits = 0;
  for (let i = 0; i < GRID; i++)
    for (let j = 0; j < GRID; j++) {
      const x = r.left + ((i + 0.5) / GRID) * r.width;
      const y = r.top + ((j + 0.5) / GRID) * r.height;
      if (shows.every((f) => f(x, y))) hits++;
    }
  const shownShare = r.width * r.height > 0 ? hits / (GRID * GRID) : 0;
  const reasons = [];
  if (shown < min) reasons.push(`opacity ${shown.toFixed(3)} below ${min}`);
  if (!visible) reasons.push("visibility hidden");
  if (shownShare < minShown) reasons.push(`clip-path leaves ${shownShare.toFixed(3)} of the box (below ${minShown})`);
  if (!inside) reasons.push(`box ${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)} is not inside the viewport`);
  return {
    ...base,
    pass: reasons.length === 0,
    heading: { tag: h.tagName.toLowerCase(), text: (h.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 120) },
    opacity: Math.round(shown * 1000) / 1000,
    box: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
    shown: Math.round(shownShare * 1000) / 1000,
    unmeasuredClips,
    reason: reasons.join("; ") || null,
  };
}

/** The check on an open Playwright page. */
export const firstScreen = (page) => page.evaluate(firstScreenProbe, [FIRST_SCREEN_MIN_OPACITY, FIRST_SCREEN_MIN_SHOWN]);
