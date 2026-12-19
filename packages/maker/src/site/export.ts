import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "parse5";
import { elementsInOrder, type HtmlNode } from "./html";
import { isScrollSiteDir, readScrollRuntime, SCROLL_RUNTIME_FOLDER, SCROLL_SCRIPT_SRCS, scrollRuntimeProblems } from "./scroll";
import { cssProblems } from "./tailwind";

export class SiteExportError extends Error {}
export interface SiteExportResult { files: string[]; bytes: number; }

const LOAD_ATTRS = new Set(["src", "poster", "srcset", "data", "background", "action", "formaction", "ping", "manifest", "imagesrcset"]);
const MEDIA_FILE = /^media\/[A-Za-z0-9._-]+$/;

export function htmlProblems(html: string, opts: { scroll?: boolean } = {}): string[] {
  const out: string[] = [], runtimeSeen = new Set<string>();
  for (const n of elementsInOrder(parse(html) as unknown as HtmlNode, true)) {
    const tag = n.tagName;
    if (tag === "script") {
      const src = n.attrs.length === 1 && n.attrs[0]!.name === "src" ? n.attrs[0]!.value : null;
      if (opts.scroll && src !== null && SCROLL_SCRIPT_SRCS.includes(src) && !n.childNodes.length && !runtimeSeen.has(src)) runtimeSeen.add(src);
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
      if (["use", "image", "feimage"].includes(tag.toLowerCase()) && (a.name === "href" || a.name === "xlink:href") && !(MEDIA_FILE.test(v) || v.startsWith("data:") || v.startsWith("#"))) out.push(`${tag} ${a.name}=${v.slice(0, 80)}`);
      if (tag === "meta" && a.name === "http-equiv" && /^\s*refresh\s*$/i.test(v)) out.push("meta refresh");
      if (tag === "base" && a.name === "href") out.push("base href");
    }
  }
  return out;
}

export function pageMediaNames(html: string): Set<string> {
  const out = new Set<string>();
  for (const n of elementsInOrder(parse(html) as unknown as HtmlNode, true)) {
    for (const a of n.attrs) {
      const v = a.value.trim();
      if ((a.name === "src" || a.name === "poster" || a.name === "href" || a.name === "xlink:href") && MEDIA_FILE.test(v)) out.add(v.slice(6));
    }
  }
  return out;
}

export const cssMediaNames = (css: string): Set<string> => new Set([...css.matchAll(/url\(\s*(["']?)media\/([A-Za-z0-9_-][A-Za-z0-9._-]*)\1\s*\)/g)].map((m) => m[2]!));

export function plainFile(p: string): number | null {
  try { const st = lstatSync(p); return st.isFile() && !st.isSymbolicLink() ? st.size : null; } catch { return null; }
}

export function revMediaNames(revDir: string): Set<string> {
  const out = new Set<string>();
  for (const f of readdirSync(revDir)) {
    if (!(f.endsWith(".html") || f === "styles.css") || plainFile(join(revDir, f)) === null) continue;
    const text = readFileSync(join(revDir, f), "utf8");
    for (const name of f.endsWith(".css") ? cssMediaNames(text) : pageMediaNames(text)) out.add(name);
  }
  return out;
}

export function exportSite(revDir: string, mediaDir: string, outDir: string): SiteExportResult {
  const pages = readdirSync(revDir).filter((f) => f.endsWith(".html") || f === "styles.css").sort();
  if (!pages.includes("index.html")) throw new SiteExportError("the site has no index.html");
  const scroll = isScrollSiteDir(revDir), problems = scroll ? scrollRuntimeProblems(revDir) : [];
  const used = new Set<string>(), texts = new Map<string, string>();
  for (const f of pages) {
    if (plainFile(join(revDir, f)) === null) throw new SiteExportError(`${f} is not a plain file`);
    const text = readFileSync(join(revDir, f), "utf8");
    texts.set(f, text);
    problems.push(...(f.endsWith(".css") ? cssProblems(text) : htmlProblems(text, { scroll })).map((p) => `${f}: ${p}`));
    for (const name of f.endsWith(".css") ? cssMediaNames(text) : pageMediaNames(text)) used.add(name);
  }
  if (problems.length) throw new SiteExportError(`not self-contained: ${problems.slice(0, 5).join("; ")}`);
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
  for (const [f, text] of texts) { writeFileSync(join(outDir, f), text); bytes += Buffer.byteLength(text); files.push(f); }
  if (scroll) {
    mkdirSync(join(outDir, SCROLL_RUNTIME_FOLDER), { recursive: true });
    for (const [f, b] of readScrollRuntime()) { const rel = `${SCROLL_RUNTIME_FOLDER}/${f}`; writeFileSync(join(outDir, rel), b); bytes += b.byteLength; files.push(rel); }
  }
  for (const [name, size] of sizes) { copyFileSync(join(mediaDir, name), join(outDir, "media", name)); bytes += size; files.push(`media/${name}`); }
  return { files, bytes };
}
