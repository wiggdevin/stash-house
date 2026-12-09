/** Type rules for upload paths in item payloads (owner: A). Shared by POST and PATCH /api/items. */
import { UPLOAD_IMAGE_EXTS, UPLOAD_VIDEO_EXTS, type StashItem } from "@stash/schema";

const extOf = (path: string) => path.slice(path.lastIndexOf(".") + 1).toLowerCase();
const IMAGE_EXTS = new Set<string>(UPLOAD_IMAGE_EXTS);
const VIDEO_EXTS = new Set<string>(UPLOAD_VIDEO_EXTS);

type Ref = { root: string; path?: string } | null | undefined;
const isStore = (m: Ref): m is { root: "store"; path: string } => !!m && m.root === "store" && typeof m.path === "string";

/**
 * Null when every upload in the payload has the right type, else the message for a 400.
 * Image and video items: the main file is an upload of that type, a video poster is an image. Every other upload in
 * a payload (recipe step and result media, tactic before/after/examples) is shown as an image, so it must be one.
 */
export function uploadKindProblem(kind: StashItem["kind"], payload: unknown): string | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  if (kind === "image" || kind === "video") {
    const media = p.media as Ref;
    const allowed = kind === "image" ? IMAGE_EXTS : VIDEO_EXTS;
    if (isStore(media) && !allowed.has(extOf(media.path))) return `payload.media is not a ${kind} upload`;
    if (kind === "video" && isStore(p.poster as Ref) && !IMAGE_EXTS.has(extOf((p.poster as { path: string }).path))) {
      return "payload.poster must be an image upload";
    }
    return null;
  }
  const bad: string[] = [];
  const walk = (v: unknown, at: string): void => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}[${i}]`));
    if (!v || typeof v !== "object") return;
    const o = v as Record<string, unknown>;
    if (isStore(o as Ref) && !IMAGE_EXTS.has(extOf(o.path as string))) bad.push(at);
    for (const [k, x] of Object.entries(o)) walk(x, at ? `${at}.${k}` : k);
  };
  walk(p, "payload");
  return bad.length ? `${bad.join(", ")} must be an image upload` : null;
}
