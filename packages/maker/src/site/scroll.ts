/**
 * Scroll-mode sites (roadmap 2026-12-08 "Settled design" 8, scroll.md S2). The agent and the canvas never write a
 * script: the builder adds exactly the vendored, hash-pinned runtime in ./runtime (scrollcraft 0.3.1 + Stash's boot.js)
 * and checks its bytes on every copy, every preview and every export.
 *
 * Preview: the iframe is an opaque origin, so a hash in `script-src` only matches an external script that carries the
 * same hash as `integrity` (with `crossorigin`, because the request is cross-origin from `null`). The preview adds
 * those two attributes at serve time; built and exported files keep plain tags so the export opens from disk.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SELECTION_SCRIPT_HASH } from "./preview";
import { SCROLL_RUNTIME_DIR, SCROLL_RUNTIME_SERVED_HASHES, SCROLL_RUNTIME_STORED_HASHES, SCROLL_RUNTIME_STORED_SOURCES, type ScrollRuntimeFile } from "./runtime/hashes";

export class ScrollRuntimeError extends Error {}

/** Folder of the runtime inside a built rev and an export. */
export const SCROLL_RUNTIME_FOLDER = "runtime";
/** Files copied into a scroll site (the licence ships with every copy). */
export const SCROLL_SITE_FILES = ["scrollcraft.js", "scrollcraft.css", "boot.js", "LICENSE"] as const;
const SCRIPTS = ["scrollcraft.js", "boot.js"] as const;

const sha256 = (b: Buffer) => createHash("sha256").update(b).digest();
const hex = (b: Buffer) => sha256(b).toString("hex");
/** `sha256-<base64>` of a served runtime file, from its served pin. */
export const runtimeIntegrity = (f: ScrollRuntimeFile) => `sha256-${Buffer.from(SCROLL_RUNTIME_SERVED_HASHES[f], "hex").toString("base64")}`;

type SiteFile = (typeof SCROLL_SITE_FILES)[number];
function readRuntime(dir: string, source: (f: ScrollRuntimeFile) => string, pin: Readonly<Record<ScrollRuntimeFile, string>>): Map<SiteFile, Buffer> {
  const out = new Map<SiteFile, Buffer>();
  for (const f of SCROLL_SITE_FILES) {
    const bytes = readFileSync(join(/*turbopackIgnore: true*/ dir, f === "LICENSE" ? f : source(f)));
    if (f !== "LICENSE" && hex(bytes) !== pin[f]) throw new ScrollRuntimeError(`the scroll runtime file ${f} does not match its pinned hash`);
    out.set(f, bytes);
  }
  return out;
}

/** The served runtime files (preview and export), each checked against the served pin (throws when one was changed). */
export function readScrollRuntime(dir: string = SCROLL_RUNTIME_DIR): Map<SiteFile, Buffer> {
  return readRuntime(dir, (f) => f, SCROLL_RUNTIME_SERVED_HASHES);
}

/** The runtime files a rev stores, each checked against the stored pin (upstream 0.3.1 scrollcraft.js; hashes.ts). */
export function readStoredScrollRuntime(dir: string = SCROLL_RUNTIME_DIR): Map<SiteFile, Buffer> {
  return readRuntime(dir, (f) => SCROLL_RUNTIME_STORED_SOURCES[f], SCROLL_RUNTIME_STORED_HASHES);
}

/** Write the checked stored runtime into `<siteDir>/runtime/` (the four site files, nothing else). Returns the bytes written. */
export function copyScrollRuntime(siteDir: string): number {
  const files = readStoredScrollRuntime();
  const dir = join(siteDir, SCROLL_RUNTIME_FOLDER);
  mkdirSync(dir, { recursive: true });
  let bytes = 0;
  for (const [f, b] of files) {
    writeFileSync(join(dir, f), b);
    bytes += b.byteLength;
  }
  return bytes;
}

/** True when a built rev (or export) folder is a scroll site. */
export function isScrollSiteDir(dir: string): boolean {
  try {
    return lstatSync(join(dir, SCROLL_RUNTIME_FOLDER)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Problems with the runtime in a site folder: a missing, linked, extra or changed file. Empty = byte-identical to
 * the stored pin. The stored copy is never served or exported: preview and export use the served runtime.
 */
export function scrollRuntimeProblems(siteDir: string): string[] {
  const dir = join(siteDir, SCROLL_RUNTIME_FOLDER);
  const out: string[] = [];
  for (const f of SCROLL_SITE_FILES) {
    const p = join(dir, f);
    try {
      const st = lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) {
        out.push(`runtime/${f} is not a plain file`);
        continue;
      }
    } catch {
      out.push(`runtime/${f} is missing`);
      continue;
    }
    if (f !== "LICENSE" && hex(readFileSync(p)) !== SCROLL_RUNTIME_STORED_HASHES[f]) out.push(`runtime/${f} was changed (sha256 does not match the pinned runtime)`);
  }
  return out;
}

/** Head tag of a scroll page (before styles.css, so the site's own CSS wins). */
export const SCROLL_HEAD_TAGS = `<link rel="stylesheet" href="${SCROLL_RUNTIME_FOLDER}/scrollcraft.css">`;
/** Body-end tags of a scroll page: the runtime, then boot (no inline script anywhere). */
export const SCROLL_BODY_TAGS = SCRIPTS.map((f) => `<script src="${SCROLL_RUNTIME_FOLDER}/${f}"></script>`).join("");
/** Every `<script>` a scroll page may carry, by its src. */
export const SCROLL_SCRIPT_SRCS: readonly string[] = SCRIPTS.map((f) => `${SCROLL_RUNTIME_FOLDER}/${f}`);

/**
 * CSS appended to a scroll site's styles.css (after Tailwind):
 * - JavaScript off (the export renderer, a reader with scripts off): every cue, kinetic line and flow reveal is shown
 *   settled, and the poster stands in for a scrub video, so the page reads top to bottom.
 * - Reduced motion: a readable static page. The runtime already skips the video fetch and the transforms; this also
 *   shows every text at full opacity and lets pinned acts collapse to their stage, so nothing waits on scroll.
 * - Link and form-control colour: the runtime stylesheet is unlayered, so its `:where(a) { color: inherit }` and
 *   `button, … { font: inherit; color: inherit }` beat Tailwind's layered utilities (a `text-*` button label took the
 *   section's colour). These unlayered rules have the same specificity and come later (styles.css is linked after the
 *   runtime), so they win and roll the property back to the layers: the utility when there is one, else preflight's
 *   inherit. Nothing else changes, so the runtime's engine rules (reveal, sticky stage) still beat utilities.
 */
export const SCROLL_FALLBACK_CSS = `
/* stash scroll: let utilities colour links and form controls over the runtime's resets */
:where(a) { color: revert-layer; }
button, input, select, textarea { font: revert-layer; color: revert-layer; }

/* stash scroll fallbacks */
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

/** CSP of a scroll site's preview: the static one plus the two runtime hashes, blob: media and same-site fetch. */
export const SCROLL_PREVIEW_CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "media-src 'self' blob:",
  "connect-src 'self'",
  `script-src '${SELECTION_SCRIPT_HASH}' '${runtimeIntegrity("scrollcraft.js")}' '${runtimeIntegrity("boot.js")}'`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-scripts",
].join("; ");

/**
 * The page with `integrity` + `crossorigin` on exactly the builder's runtime tags (serve time, preview only). A tag
 * that is not byte-identical to SCROLL_BODY_TAGS gets nothing and is then refused by the CSP.
 */
export function addRuntimeIntegrity(html: string): string {
  let out = html;
  for (const f of SCRIPTS) {
    out = out.replace(`<script src="${SCROLL_RUNTIME_FOLDER}/${f}"></script>`, `<script src="${SCROLL_RUNTIME_FOLDER}/${f}" integrity="${runtimeIntegrity(f)}" crossorigin="anonymous"></script>`);
  }
  return out;
}
