/** First-screen heading visibility check before scroll (opacity, visibility, viewport box, clip-path). */
const MIN_OPACITY = 0.9;
const MIN_SHOWN = 0.9;

function firstScreenProbe([min, minShown]) {
  const h = document.querySelector("h1") ?? document.querySelector("h2");
  const base = { scrollY: Math.round(window.scrollY), viewport: [window.innerWidth, window.innerHeight] };
  if (!h) return { ...base, pass: false, heading: null, reason: "no h1 or h2" };
  let opacity = 1, units = 1;
  for (let e = h; e; e = e.parentElement) opacity *= Number.parseFloat(getComputedStyle(e).opacity);
  for (const u of h.querySelectorAll(".sc-split__i")) units = Math.min(units, Number.parseFloat(getComputedStyle(u).opacity));
  const shown = opacity * units, r = h.getBoundingClientRect();
  const inside = r.width > 0 && r.height > 0 && r.top >= -1 && r.left >= -1 && r.bottom <= window.innerHeight + 1 && r.right <= window.innerWidth + 1;
  const visible = getComputedStyle(h).visibility === "visible";
  const len = (v, size) => (v.endsWith("%") ? (Number.parseFloat(v) / 100) * size : Number.parseFloat(v) || 0);
  const shows = [], unmeasuredClips = [];
  for (let e = h; e; e = e.parentElement) {
    const cp = getComputedStyle(e).clipPath;
    if (!cp || cp === "none") continue;
    const b = e.getBoundingClientRect();
    const inset = /^inset\(([^)]*)\)/.exec(cp);
    const circle = /^circle\(\s*([\d.]+(?:px|%))(?:\s+at\s+([\d.]+(?:px|%))\s+([\d.]+(?:px|%)))?/.exec(cp);
    if (inset) {
      const [t, rt = t, bt = t, lt = rt] = inset[1].split(/\s+round\s+/)[0].trim().split(/\s+/);
      const box = { l: b.left + len(lt, b.width), t: b.top + len(t, b.height), r: b.right - len(rt, b.width), b: b.bottom - len(bt, b.height) };
      shows.push((x, y) => x >= box.l && x <= box.r && y >= box.t && y <= box.b);
    } else if (circle) {
      const rad = len(circle[1], Math.hypot(b.width, b.height) / Math.SQRT2);
      const cx = b.left + len(circle[2] ?? "50%", b.width), cy = b.top + len(circle[3] ?? "50%", b.height);
      shows.push((x, y) => Math.hypot(x - cx, y - cy) <= rad);
    } else unmeasuredClips.push(cp.slice(0, 60));
  }
  const GRID = 20;
  let hits = 0;
  for (let i = 0; i < GRID; i++)
    for (let j = 0; j < GRID; j++)
      if (shows.every((f) => f(r.left + ((i + 0.5) / GRID) * r.width, r.top + ((j + 0.5) / GRID) * r.height))) hits++;
  const shownShare = r.width * r.height > 0 ? hits / (GRID * GRID) : 0;
  const reasons = [
    shown < min && `opacity ${shown.toFixed(3)} below ${min}`,
    !visible && "visibility hidden",
    shownShare < minShown && `clip-path leaves ${shownShare.toFixed(3)} of the box (below ${minShown})`,
    !inside && `box ${Math.round(r.left)},${Math.round(r.top)} to ${Math.round(r.right)},${Math.round(r.bottom)} is not inside the viewport`,
  ].filter(Boolean);
  return {
    ...base, pass: !reasons.length,
    heading: { tag: h.tagName.toLowerCase(), text: (h.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 120) },
    opacity: Math.round(shown * 1000) / 1000, shown: Math.round(shownShare * 1000) / 1000,
    box: [r.left, r.top, r.right, r.bottom].map(Math.round), unmeasuredClips, reason: reasons.join("; ") || null,
  };
}

export const firstScreen = (page) => page.evaluate(firstScreenProbe, [MIN_OPACITY, MIN_SHOWN]);
