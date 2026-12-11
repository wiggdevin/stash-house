import { requestStoreScope } from "@/lib/auth/context";
/**
 * Serve one file of a built site to the sandboxed preview iframe (Maker-D). The iframe has `sandbox="allow-scripts"`
 * without allow-same-origin, so it runs in an opaque origin: it cannot read the app's cookies, storage or APIs, and
 * its requests carry `Sec-Fetch-Site: cross-site` (the caller check is Host-only). Every answer carries the strict CSP
 * and nosniff; fonts this rev uses add `Access-Control-Allow-Origin: *` on GET (font loads are CORS requests with
 * Origin: null; see allowAnyOrigin for the exact scope).
 * HTML gets the selection script at serve time, so built and exported files stay script-free.
 *
 * A scroll-mode rev (a `runtime/` folder) is served under SCROLL_PREVIEW_CSP: the selection script plus exactly the two
 * pinned runtime scripts by hash. A hash only matches an external script that carries it as `integrity`, so the page
 * gets `integrity` + `crossorigin` on the builder's runtime tags here, and the runtime files are refused unless their
 * bytes match the pin. The runtime loads the scrub video with fetch() into a blob: from the opaque origin that is a
 * CORS request, so the rev's own videos (and the runtime scripts) answer `Access-Control-Allow-Origin: *` like fonts do.
 */
import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { getStore, insideReal, makesHome, MakeStore, parseRange, workspaceMediaPath, openMediaScope } from "@stash/data";
import { addRuntimeIntegrity, injectPreviewScript, isScrollSiteDir, readScrollRuntime, SCROLL_PREVIEW_CSP, SCROLL_RUNTIME_FOLDER, revMediaNames, scrollRuntimeProblems, SITE_PREVIEW_CSP } from "@stash/maker/site";
import { MakeIdSchema } from "@stash/schema";
import { siteMediaDir, siteRevDir } from "./paths";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};
const PAGE_RE = /^[a-z0-9][a-z0-9-]{0,39}\.html$/;
const MEDIA_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;
const REV_RE = /^[1-9]\d{0,6}$/;
/** Runtime files the preview serves (the licence is in the export only). */
const RUNTIME_FILES = new Set(["scrollcraft.js", "scrollcraft.css", "boot.js"]);

export const PREVIEW_HEADERS = {
  "Content-Security-Policy": SITE_PREVIEW_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;
/** Headers of every answer for a scroll-mode rev. */
export const SCROLL_PREVIEW_HEADERS = { ...PREVIEW_HEADERS, "Content-Security-Policy": SCROLL_PREVIEW_CSP } as const;

function answer(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status, headers: { ...PREVIEW_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/** `root/name` when it is a regular file whose real path stays inside root's real path. */
function containedFile(root: string, name: string): { path: string; size: number } | null {
  try {
    const realRoot = realpathSync(root);
    // The rev or media folder itself must not be a link out of the makes home (audit 2026-12-09).
    if (!insideReal(makesHome(), realRoot)) return null;
    const scope=openMediaScope();
    const rel=relative(workspaceMediaPath(scope),join(root,name));
    const real = realpathSync(workspaceMediaPath(scope,rel));
    if (!real.startsWith(realRoot + sep)) return null;
    const st = statSync(real);
    return st.isFile() ? { path: real, size: st.size } : null;
  } catch {
    return null;
  }
}

/** True when a page or the stylesheet of this rev loads `media/<name>`: its parsed references, not a substring. */
function revNamesMedia(revDir: string, name: string): boolean {
  try {
    return revMediaNames(revDir).has(name);
  } catch {
    return false;
  }
}

/**
 * Whether an answer carries `Access-Control-Allow-Origin: *` (review 2z W1: it was every video and every font of the
 * shared media folder, for any method). The opaque-origin iframe (Origin: null) needs CORS for exactly three reads:
 * fonts, the pinned runtime scripts (loaded with `crossorigin` so their SRI hash applies) and the scrub video the
 * runtime fetch()es into a blob:. So: GET only (HEAD and every other method get none), never credentials, the runtime
 * only for a scroll rev whose runtime matches the pin, and media only when this rev's own pages or stylesheet name it
 * (fonts in any rev, videos in a scroll rev). Any other file of the shared media folder stays same-origin only.
 */
function allowAnyOrigin(o: { head: boolean; scroll: boolean; isRuntime: boolean; type: string; revDir: string; mediaName: string | null }): boolean {
  if (o.head) return false;
  if (o.isRuntime) return o.scroll && o.type.startsWith("text/javascript");
  if (!o.mediaName) return false;
  const kind = o.type.startsWith("font/") || (o.scroll && o.type.startsWith("video/"));
  return kind && revNamesMedia(o.revDir, o.mediaName);
}

/** Which file a preview path names, or null (404). Empty path = index.html. */
export function previewTarget(makeId: string, rev: number, path: readonly string[]): { root: string; name: string } | null {
  const parts = path.length ? path : ["index.html"];
  if (parts.length === 1 && (PAGE_RE.test(parts[0]!) || parts[0] === "styles.css")) return { root: siteRevDir(makeId, rev), name: parts[0]! };
  if (parts.length === 2 && parts[0] === "media" && MEDIA_RE.test(parts[1]!) && !parts[1]!.includes("..")) return { root: siteMediaDir(makeId), name: parts[1]! };
  if (parts.length === 2 && parts[0] === SCROLL_RUNTIME_FOLDER && RUNTIME_FILES.has(parts[1]!)) return { root: siteRevDir(makeId, rev), name: `${SCROLL_RUNTIME_FOLDER}/${parts[1]!}` };
  return null;
}

export function servePreview(req: Request, params: { makeId: string; rev: string; path?: string[] }, head: boolean): Response {
  if (!MakeIdSchema.safeParse(params.makeId).success || !REV_RE.test(params.rev)) return answer(404, "not found");
  const rev = Number(params.rev);
  const make = new MakeStore(getStore(requestStoreScope(req))).get(params.makeId);
  if (!make || make.makeType !== "site" || rev > make.rev) return answer(404, "not found");
  // A bare `/makes/site/<id>/<rev>` would resolve `styles.css` and media one segment up; send it to the page itself
  // (audit 2026-12-09 #29). Not a trailing-slash redirect: Next strips trailing slashes and would loop.
  if (!params.path?.length) {
    const here = new URL(req.url).pathname.replace(/\/+$/, "");
    return new Response(null, { status: 308, headers: { ...PREVIEW_HEADERS, Location: `${here}/index.html`, "Cache-Control": "no-store" } });
  }
  const target = previewTarget(params.makeId, rev, params.path);
  const type = target ? TYPES[extname(target.name).toLowerCase()] : undefined;
  if (!target || !type) return answer(404, "not found");
  const scroll = isScrollSiteDir(siteRevDir(params.makeId, rev));
  const isRuntime = target.name.startsWith(`${SCROLL_RUNTIME_FOLDER}/`);
  // A runtime file only for a scroll rev whose stored runtime is byte-identical to the stored pin. The bytes served
  // are always the served runtime (runtime/hashes.ts): the page's integrity attribute names them.
  if (isRuntime && (!scroll || scrollRuntimeProblems(target.root).length)) return answer(404, "not found");
  if (type.startsWith("text/javascript") && !isRuntime) return answer(404, "not found");
  const file = containedFile(target.root, target.name);
  if (!file) return answer(404, "not found");
  const base = scroll ? SCROLL_PREVIEW_HEADERS : PREVIEW_HEADERS;
  const headers: Record<string, string> = { ...base, "Content-Type": type, "Cache-Control": type.startsWith("text/") ? "no-cache" : "private, max-age=3600" };
  const mediaName = params.path[0] === "media" ? target.name : null;
  if (allowAnyOrigin({ head, scroll, isRuntime, type, revDir: siteRevDir(params.makeId, rev), mediaName })) headers["Access-Control-Allow-Origin"] = "*";
  if (isRuntime) {
    const bytes = readScrollRuntime().get(target.name.slice(SCROLL_RUNTIME_FOLDER.length + 1) as "scrollcraft.js")!;
    headers["Content-Length"] = String(bytes.byteLength);
    return new Response(head ? null : new Uint8Array(bytes), { headers });
  }
  if (type.startsWith("text/html")) {
    const page = readFileSync(file.path, "utf8");
    const body = injectPreviewScript(scroll ? addRuntimeIntegrity(page) : page);
    headers["Content-Length"] = String(Buffer.byteLength(body));
    return new Response(head ? null : body, { headers });
  }
  headers["Accept-Ranges"] = "bytes";
  const range = type.startsWith("video/") ? parseRange(req.headers.get("range"), file.size) : null;
  if (range === "invalid") return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${file.size}` } });
  const start = range?.start ?? 0;
  const end = range?.end ?? file.size - 1;
  headers["Content-Length"] = String(file.size === 0 ? 0 : end - start + 1);
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;
  const body = head || file.size === 0 ? null : (Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream<Uint8Array>);
  return new Response(body, { status: range ? 206 : 200, headers });
}
