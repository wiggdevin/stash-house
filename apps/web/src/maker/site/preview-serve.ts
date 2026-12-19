import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { getStore, insideReal, makesHome, MakeStore, openMediaScope, parseRange, workspaceMediaPath } from "@stash/data";
import { addRuntimeIntegrity, injectPreviewScript, isScrollSiteDir, readScrollRuntime, revMediaNames, SCROLL_PREVIEW_CSP, SCROLL_RUNTIME_FOLDER, scrollRuntimeProblems, SITE_PREVIEW_CSP } from "@stash/maker/site";
import { MakeIdSchema } from "@stash/schema";
import { requestStoreScope } from "@/lib/auth/context";
import { siteMediaDir, siteRevDir } from "./paths";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".avif": "image/avif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
};
const PAGE_RE = /^[a-z0-9][a-z0-9-]{0,39}\.html$/, MEDIA_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/, REV_RE = /^[1-9]\d{0,6}$/;
const RUNTIME_FILES = new Set(["scrollcraft.js", "scrollcraft.css", "boot.js"]);
const PREVIEW_HEADERS = { "Content-Security-Policy": SITE_PREVIEW_CSP, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } as const;
const SCROLL_PREVIEW_HEADERS = { ...PREVIEW_HEADERS, "Content-Security-Policy": SCROLL_PREVIEW_CSP } as const;

const answer = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { ...PREVIEW_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

function containedFile(root: string, name: string): { path: string; size: number } | null {
  try {
    const realRoot = realpathSync(root);
    if (!insideReal(makesHome(), realRoot)) return null;
    const scope = openMediaScope();
    const real = realpathSync(workspaceMediaPath(scope, relative(workspaceMediaPath(scope), join(root, name))));
    if (!real.startsWith(realRoot + sep)) return null;
    const st = statSync(real);
    return st.isFile() ? { path: real, size: st.size } : null;
  } catch { return null; }
}

function allowAnyOrigin(o: { head: boolean; scroll: boolean; isRuntime: boolean; type: string; revDir: string; mediaName: string | null }): boolean {
  if (o.head) return false;
  if (o.isRuntime) return o.scroll && o.type.startsWith("text/javascript");
  if (!o.mediaName || !(o.type.startsWith("font/") || (o.scroll && o.type.startsWith("video/")))) return false;
  try { return revMediaNames(o.revDir).has(o.mediaName); } catch { return false; }
}

function previewTarget(makeId: string, rev: number, path: readonly string[]): { root: string; name: string } | null {
  const parts = path.length ? path : ["index.html"];
  if (parts.length === 1 && (PAGE_RE.test(parts[0]!) || parts[0] === "styles.css")) return { root: siteRevDir(makeId, rev), name: parts[0]! };
  if (parts.length === 2 && parts[0] === "media" && MEDIA_RE.test(parts[1]!) && !parts[1]!.includes("..")) return { root: siteMediaDir(makeId), name: parts[1]! };
  if (parts.length === 2 && parts[0] === SCROLL_RUNTIME_FOLDER && RUNTIME_FILES.has(parts[1]!)) return { root: siteRevDir(makeId, rev), name: `${SCROLL_RUNTIME_FOLDER}/${parts[1]!}` };
  return null;
}

export function servePreview(req: Request, params: { makeId: string; rev: string; path?: string[] }, head: boolean): Response {
  if (!MakeIdSchema.safeParse(params.makeId).success || !REV_RE.test(params.rev)) return answer(404, "not found");
  const rev = Number(params.rev), make = new MakeStore(getStore(requestStoreScope(req))).get(params.makeId);
  if (!make || make.makeType !== "site" || rev > make.rev) return answer(404, "not found");
  if (!params.path?.length) {
    const here = new URL(req.url).pathname.replace(/\/+$/, "");
    return new Response(null, { status: 308, headers: { ...PREVIEW_HEADERS, Location: `${here}/index.html`, "Cache-Control": "no-store" } });
  }
  const target = previewTarget(params.makeId, rev, params.path);
  const type = target ? TYPES[extname(target.name).toLowerCase()] : undefined;
  if (!target || !type) return answer(404, "not found");
  const revDir = siteRevDir(params.makeId, rev);
  const scroll = isScrollSiteDir(revDir);
  const isRuntime = target.name.startsWith(`${SCROLL_RUNTIME_FOLDER}/`);
  if ((isRuntime && (!scroll || scrollRuntimeProblems(target.root).length)) || (type.startsWith("text/javascript") && !isRuntime)) return answer(404, "not found");
  const file = containedFile(target.root, target.name);
  if (!file) return answer(404, "not found");
  const headers: Record<string, string> = { ...(scroll ? SCROLL_PREVIEW_HEADERS : PREVIEW_HEADERS), "Content-Type": type, "Cache-Control": type.startsWith("text/") ? "no-cache" : "private, max-age=3600" };
  if (allowAnyOrigin({ head, scroll, isRuntime, type, revDir, mediaName: params.path[0] === "media" ? target.name : null })) headers["Access-Control-Allow-Origin"] = "*";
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
  const start = range?.start ?? 0, end = range?.end ?? file.size - 1;
  headers["Content-Length"] = String(file.size === 0 ? 0 : end - start + 1);
  if (range) headers["Content-Range"] = `bytes ${start}-${end}/${file.size}`;
  const body = head || file.size === 0 ? null : (Readable.toWeb(createReadStream(file.path, { start, end })) as ReadableStream<Uint8Array>);
  return new Response(body, { status: range ? 206 : 200, headers });
}
