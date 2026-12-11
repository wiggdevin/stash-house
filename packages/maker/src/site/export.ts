/**
 * Self-contained export (Maker-D): the pages and styles.css of one rev plus only the media they use, in a fresh
 * folder that opens from disk. Refused when anything would load from the network, a module import or any script
 * remains (built files never carry the preview script; this checks again).
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { cssProblems } from "./tailwind";
import { isScrollSiteDir, readScrollRuntime, SCROLL_RUNTIME_FOLDER, SCROLL_SCRIPT_SRCS, scrollRuntimeProblems } from "./scroll";

type Node = DefaultTreeAdapterMap["node"];

export class SiteExportError extends Error {}

const LOAD_ATTRS = new Set(["src", "poster", "srcset", "data", "background", "action", "formaction", "ping", "manifest", "imagesrcset"]);
const MEDIA_FILE = /^media\/[A-Za-z0-9._-]+$/;

/**
 * Everything in a page that would load from outside the folder, run code, or import a module. With `scroll`, exactly
 * the vendored runtime is allowed: `<script src="runtime/scrollcraft.js">` and `runtime/boot.js` (empty, no other
 * attribute, each at most once) and the `runtime/scrollcraft.css` stylesheet. Their bytes are checked separately.
 */
export function htmlProblems(html: string, opts: { scroll?: boolean } = {}): string[] {
  const out: string[] = [];
  const runtimeSeen = new Set<string>();
  const stack: Node[] = [parse(html)];
  while (stack.length) {
    const n = stack.pop()!;
    if ("tagName" in n) {
      const tag = n.tagName;
      if (tag === "script") {
        const src = n.attrs.length === 1 && n.attrs[0]!.name === "src" ? n.attrs[0]!.value : null;
        const ok = opts.scroll && src !== null && SCROLL_SCRIPT_SRCS.includes(src) && n.childNodes.length === 0 && !runtimeSeen.has(src);
        if (ok) runtimeSeen.add(src!);
        else out.push(opts.scroll ? `a script that is not the scroll runtime${src ? ` (${src.slice(0, 80)})` : ""}` : "a script");
      }
      if (tag === "iframe" || tag === "object" || tag === "embed") out.push(`<${tag}>`);
      if (tag === "style" && /@import|url\(/i.test(JSON.stringify(n.childNodes.map((c) => (c as { value?: string }).value ?? "")))) out.push("inline CSS import");
      for (const a of n.attrs) {
        const v = a.value.trim();
        if (/^on/i.test(a.name)) out.push(`inline handler ${a.name}`);
        if (a.name === "style" && /url\(/i.test(v)) out.push("inline style url()");
        const runtimeScript = opts.scroll && tag === "script" && a.name === "src" && SCROLL_SCRIPT_SRCS.includes(v);
        if (LOAD_ATTRS.has(a.name) && !runtimeScript && !(MEDIA_FILE.test(v) || v.startsWith("data:"))) out.push(`${tag} ${a.name}=${v.slice(0, 80)}`);
        if (tag === "link" && a.name === "href" && !/^[a-z0-9-]+\.css$/.test(v) && !(opts.scroll && v === `${SCROLL_RUNTIME_FOLDER}/scrollcraft.css`)) out.push(`stylesheet ${v.slice(0, 80)}`);
        if (a.name === "href" && /^\s*javascript:/i.test(v)) out.push("javascript: link");
        // An SVG <use>, <image> or <feImage> loads its href; a refresh meta and a <base> redirect the whole page (audit #26).
        if ((["use", "image", "feimage"].includes(tag.toLowerCase())) && (a.name === "href" || a.name === "xlink:href") && !(MEDIA_FILE.test(v) || v.startsWith("data:") || v.startsWith("#"))) out.push(`${tag} ${a.name}=${v.slice(0, 80)}`);
        if (tag === "meta" && a.name === "http-equiv" && /^\s*refresh\s*$/i.test(v)) out.push("meta refresh");
        if (tag === "base" && a.name === "href") out.push("base href");
      }
    }
    if ("childNodes" in n) stack.push(...n.childNodes);
    if ("content" in n && n.content) stack.push(n.content as Node);
  }
  return out;
}

/** Media file names a built page loads: src, poster, href and xlink:href attributes equal to `media/<name>` (parsed). */
export function pageMediaNames(html: string): Set<string> {
  const out = new Set<string>();
  const stack: Node[] = [parse(html)];
  while (stack.length) {
    const n = stack.pop()!;
    if ("tagName" in n) {
      for (const a of n.attrs) {
        const v = a.value.trim();
        if ((a.name === "src" || a.name === "poster" || a.name === "href" || a.name === "xlink:href") && MEDIA_FILE.test(v)) out.add(v.slice("media/".length));
      }
    }
    if ("childNodes" in n) stack.push(...n.childNodes);
    if ("content" in n && n.content) stack.push(n.content as Node);
  }
  return out;
}

/** Media file names a built stylesheet loads: whole `url(media/<name>)` values, quoted or not. */
export function cssMediaNames(css: string): Set<string> {
  return new Set([...css.matchAll(/url\(\s*(["']?)media\/([A-Za-z0-9_-][A-Za-z0-9._-]*)\1\s*\)/g)].map((m) => m[2]!));
}

/**
 * Every media file one rev loads (review 2z W1 verify): the parsed references of its pages and stylesheet. Export copies
 * exactly these, and the preview allows cross-origin reads of exactly these.
 */
export function revMediaNames(revDir: string): Set<string> {
  const out = new Set<string>();
  for (const f of readdirSync(revDir)) {
    if (!(f.endsWith(".html") || f === "styles.css") || plainFile(join(revDir, f)) === null) continue;
    const text = readFileSync(join(revDir, f), "utf8");
    for (const name of f.endsWith(".css") ? cssMediaNames(text) : pageMediaNames(text)) out.add(name);
  }
  return out;
}

export interface SiteExportResult {
  files: string[];
  bytes: number;
}

/** Size of `p` when it is a regular file and not a symlink (audit 2026-12-09: export never follows a link out). */
export function plainFile(p: string): number | null {
  try {
    const st = lstatSync(p);
    return st.isFile() && !st.isSymbolicLink() ? st.size : null;
  } catch {
    return null;
  }
}

/**
 * Copy rev `revDir` (+ the media it uses from `mediaDir`) into a fresh `outDir`. A scroll site (a `runtime/` folder in
 * the rev) also copies the runtime, after checking every runtime file byte for byte against the pinned hashes: a
 * changed, missing or linked runtime file refuses the export.
 */
export function exportSite(revDir: string, mediaDir: string, outDir: string): SiteExportResult {
  const pages = readdirSync(revDir).filter((f) => f.endsWith(".html") || f === "styles.css").sort();
  if (!pages.some((f) => f === "index.html")) throw new SiteExportError("the site has no index.html");
  const scroll = isScrollSiteDir(revDir);
  const problems: string[] = scroll ? scrollRuntimeProblems(revDir) : [];
  const used = new Set<string>();
  const texts = new Map<string, string>();
  for (const f of pages) {
    if (plainFile(join(revDir, f)) === null) throw new SiteExportError(`${f} is not a plain file`);
    const text = readFileSync(join(revDir, f), "utf8");
    texts.set(f, text);
    problems.push(...(f.endsWith(".css") ? cssProblems(text) : htmlProblems(text, { scroll })).map((p) => `${f}: ${p}`));
    // Only real references (parsed attributes and CSS url()); page text that mentions "media/" is not one.
    for (const name of f.endsWith(".css") ? cssMediaNames(text) : pageMediaNames(text)) used.add(name);
  }
  if (problems.length) throw new SiteExportError(`not self-contained: ${problems.slice(0, 5).join("; ")}`);
  // Every media file is checked before the previous export is removed, so a failed export keeps the old one.
  const sizes = new Map<string, number>();
  for (const name of [...used].sort()) {
    const size = plainFile(join(mediaDir, name));
    if (size === null) throw new SiteExportError(`media/${name} is missing`);
    sizes.set(name, size);
  }
  if (existsSync(outDir)) rmSync(outDir, { recursive: true, force: true });
  mkdirSync(join(outDir, "media"), { recursive: true });
  let bytes = 0;
  const files: string[] = [];
  for (const [f, text] of texts) {
    writeFileSync(join(outDir, f), text);
    bytes += Buffer.byteLength(text);
    files.push(f);
  }
  if (scroll) {
    // The rev's stored copy was proven identical to the stored pin above; write the served runtime (stored pin vs served
    // pin: runtime/hashes.ts), so a change after the check cannot slip in and the export gets the current runtime.
    mkdirSync(join(outDir, SCROLL_RUNTIME_FOLDER), { recursive: true });
    for (const [f, b] of readScrollRuntime()) {
      const rel = `${SCROLL_RUNTIME_FOLDER}/${f}`;
      writeFileSync(join(outDir, rel), b);
      bytes += b.byteLength;
      files.push(rel);
    }
  }
  for (const [name, size] of sizes) {
    copyFileSync(join(mediaDir, name), join(outDir, "media", name));
    bytes += size;
    files.push(`media/${name}`);
  }
  return { files, bytes };
}
