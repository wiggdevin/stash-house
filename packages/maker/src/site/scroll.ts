import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SELECTION_SCRIPT_HASH } from "./preview";
import { SCROLL_RUNTIME_DIR, SCROLL_RUNTIME_SERVED_HASHES, SCROLL_RUNTIME_STORED_HASHES, type ScrollRuntimeFile } from "./runtime/hashes";

export class ScrollRuntimeError extends Error {}
export const SCROLL_RUNTIME_FOLDER = "runtime";
export const SCROLL_SITE_FILES = ["scrollcraft.js", "scrollcraft.css", "boot.js"] as const;
const SCRIPTS = ["scrollcraft.js", "boot.js"] as const;
const hex = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export const runtimeIntegrity = (f: ScrollRuntimeFile) => `sha256-${Buffer.from(SCROLL_RUNTIME_SERVED_HASHES[f], "hex").toString("base64")}`;

// Reverts Stash patches 1-7 on scrollcraft.js to reconstruct byte-identical upstream 0.3.1 for stored revs.
const UPSTREAM_HUNKS: readonly [number, number, string][] = [
  [49, 50, '     data-sc-parallax="-0.2"  translateY by rate * act-progress * viewport.\n'],
  [116, 117, "   prefers-reduced-motion. Touch never fires them.\n"],
  [151, 157, ""],
  [316, 319, ""],
  [382, 383, ""],
  [416, 419, "        act.reveals.push({ el: c, dir: c.getAttribute('data-sc-reveal') || 'up', from: nums[0] || 0, to: nums[1] || 0.5 });\n"],
  [433, 434, "          el: c, a: num(nums[0]), b: num(nums[1]),\n"],
  [559, 561, "        var ms = parseFloat(c.getAttribute('data-sc-count-ms')) || 1400;\n"],
  [682, 684, "          V.el.addEventListener('loadedmetadata', function () {\n"],
  [698, 700, "          });\n"],
  [704, 705, "            if (V.painted) return;\n"],
  [706, 707, ""],
  [710, 711, ""],
  [719, 720, "          setTimeout(reveal, 2500);\n"],
  [921, 927, ""],
  [951, 952, ""],
  [955, 964, "          if (q.to === null) {\n"],
  [995, 999, "          var on = vis > 0.5;\n"
    + "          if (on !== (q.state === 1)) { q.state = on ? 1 : 0;"
    + " q.el.style.pointerEvents = on ? 'auto' : 'none'; }\n"],
  [1012, 1020, "          var t = smooth((a.p - R.from) / Math.max(R.to - R.from, 0.001));\n"],
  [1032, 1033, "          var kt = smooth((a.p - K.from) / Math.max(K.to - K.from, 0.001));\n"],
  [1046, 1047, "          driftB = drifts[d - 1] || D;\n"],
  [1053, 1055, ""],
  [1171, 1172, ""],
  [1174, 1175, "        tilts.push({ el: el, max: parseFloat(el.getAttribute('data-sc-tilt')) || 6, x: 0, ty: 0, tx: 0, y: 0 });\n"],
  [1177, 1178, "        magnets.push({ el: el, k: parseFloat(el.getAttribute('data-sc-magnet')) || 0.3, x: 0, y: 0, tx: 0, ty: 0 });\n"],
  [1229, 1330, ""],
  [1388, 1389, ""],
  [1404, 1407, ""],
];

function unpatchScrollcraft(served: Buffer): Buffer {
  const lines = served.toString("utf8").match(/[^\n]*\n|[^\n]+/g) ?? [], out: string[] = [];
  let cur = 0;
  for (const [start, end, rep] of UPSTREAM_HUNKS) { out.push(...lines.slice(cur, start)); if (rep) out.push(rep); cur = end; }
  return Buffer.from([...out, ...lines.slice(cur)].join(""), "utf8");
}

type SiteFile = (typeof SCROLL_SITE_FILES)[number];
function readRuntime(dir: string, pin: Readonly<Record<ScrollRuntimeFile, string>>, stored: boolean): Map<SiteFile, Buffer> {
  const out = new Map<SiteFile, Buffer>();
  for (const f of SCROLL_SITE_FILES) {
    const raw = readFileSync(join(/*turbopackIgnore: true*/ dir, f));
    const bytes = stored && f === "scrollcraft.js" ? unpatchScrollcraft(raw) : raw;
    if (hex(bytes) !== pin[f]) throw new ScrollRuntimeError(`the scroll runtime file ${f} does not match its pinned hash`);
    out.set(f, bytes);
  }
  return out;
}

export const readScrollRuntime = (dir: string = SCROLL_RUNTIME_DIR): Map<SiteFile, Buffer> => readRuntime(dir, SCROLL_RUNTIME_SERVED_HASHES, false);
export const readStoredScrollRuntime = (dir: string = SCROLL_RUNTIME_DIR): Map<SiteFile, Buffer> => readRuntime(dir, SCROLL_RUNTIME_STORED_HASHES, true);

export function copyScrollRuntime(siteDir: string): number {
  const dir = join(siteDir, SCROLL_RUNTIME_FOLDER);
  mkdirSync(dir, { recursive: true });
  let bytes = 0;
  for (const [f, b] of readStoredScrollRuntime()) { writeFileSync(join(dir, f), b); bytes += b.byteLength; }
  return bytes;
}

export function isScrollSiteDir(dir: string): boolean {
  try { return lstatSync(join(dir, SCROLL_RUNTIME_FOLDER)).isDirectory(); } catch { return false; }
}

export function scrollRuntimeProblems(siteDir: string): string[] {
  const dir = join(siteDir, SCROLL_RUNTIME_FOLDER), out: string[] = [];
  for (const f of SCROLL_SITE_FILES) {
    const p = join(dir, f);
    try { const st = lstatSync(p); if (!st.isFile() || st.isSymbolicLink()) { out.push(`runtime/${f} is not a plain file`); continue; } }
    catch { out.push(`runtime/${f} is missing`); continue; }
    if (hex(readFileSync(p)) !== SCROLL_RUNTIME_STORED_HASHES[f]) out.push(`runtime/${f} was changed (sha256 does not match the pinned runtime)`);
  }
  return out;
}

export const SCROLL_HEAD_TAGS = `<link rel="stylesheet" href="${SCROLL_RUNTIME_FOLDER}/scrollcraft.css">`;
export const SCROLL_BODY_TAGS = SCRIPTS.map((f) => `<script src="${SCROLL_RUNTIME_FOLDER}/${f}"></script>`).join("");
export const SCROLL_SCRIPT_SRCS: readonly string[] = SCRIPTS.map((f) => `${SCROLL_RUNTIME_FOLDER}/${f}`);

/** A pinned scene has no progress until the runtime runs, so its steps would paint on top of each other. Without script it stays unset: every step shows.
 *  A flow scene has no value either, so one inside a pinned scene must not take its 0.
 *  Sites built before this rule are still theirs to edit (cssMatchesBase), so keep it one block that can be taken out whole. */
export const SCENE_START_CSS = `/* stash scroll: a pinned scene opens on its first step until the runtime writes its progress */
@media (scripting: enabled) { @layer base { [data-sc-act="pin"], [data-sc-act="scrub"], [data-sc-act="pan"] { --sc-p: 0; } [data-sc-act="flow"] { --sc-p: initial; } } }

`;

/** The runtime names fonts that no site ships, outside the cascade layers, so plain text on a scroll page showed in a system font instead of the chosen one.
 *  Later than SCENE_START_CSS, and one block that can be taken out whole for the same reason. */
export const SCROLL_FONT_CSS = `/* stash scroll: text takes the site's own fonts */
:root { --sc-font-text: var(--font-sans); --sc-font-display: var(--font-display); }

`;

export const SCROLL_FALLBACK_CSS = `
/* stash scroll: let utilities colour links and form controls over the runtime's resets */
:where(a) { color: revert-layer; }
button, input, select, textarea { font: revert-layer; color: revert-layer; }

${SCROLL_FONT_CSS}${SCENE_START_CSS}/* stash scroll fallbacks */
@media (scripting: none) {
  [data-sc-cue], [data-sc-in], [data-sc-stagger] > *, [data-sc-kinetic] { opacity: 1 !important; transform: none !important; }
  [data-sc-reveal] { clip-path: none !important; }
  .sc-stage:not(:has(.sc-stage__poster)) video[data-sc-scrub] { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  [data-sc-cue], [data-sc-in], [data-sc-stagger] > *, [data-sc-kinetic], .sc-split__i { opacity: 1 !important; transform: none !important; transition: none !important; }
  [data-sc-reveal] { clip-path: none !important; }
  [data-sc-act].sc-act--pinned:not([data-sc-act="pan"]) { height: auto !important; }
  [data-sc-act]:not([data-sc-act="pan"]) > .sc-stage, [data-sc-act]:not([data-sc-act="pan"]) > [data-sc-stage] { position: relative; }
}
`;

export const SCROLL_PREVIEW_CSP = [
  "default-src 'none'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'", "media-src 'self' blob:", "connect-src 'self'",
  `script-src '${SELECTION_SCRIPT_HASH}' '${runtimeIntegrity("scrollcraft.js")}' '${runtimeIntegrity("boot.js")}'`,
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-scripts",
].join("; ");

export const addRuntimeIntegrity = (html: string): string =>
  SCRIPTS.reduce((out, f) => out.replace(`<script src="${SCROLL_RUNTIME_FOLDER}/${f}"></script>`, `<script src="${SCROLL_RUNTIME_FOLDER}/${f}" integrity="${runtimeIntegrity(f)}" crossorigin="anonymous"></script>`), html);
