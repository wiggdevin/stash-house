import { UPLOAD_IMAGE_EXTS, UPLOAD_VIDEO_EXTS, type StashItem } from "@stash/schema";

const extOf = (path: string) => path.slice(path.lastIndexOf(".") + 1).toLowerCase();
const IMAGE_EXTS = new Set<string>(UPLOAD_IMAGE_EXTS);
const VIDEO_EXTS = new Set<string>(UPLOAD_VIDEO_EXTS);
const isStore = (m: unknown): m is { root: "store"; path: string } => !!m && typeof m === "object" && (m as { root?: unknown }).root === "store" && typeof (m as { path?: unknown }).path === "string";

export function uploadKindProblem(kind: StashItem["kind"], payload: unknown): string | null {
  const p = (payload ?? {}) as Record<string, unknown>;
  if (kind === "image" || kind === "video") {
    if (isStore(p.media) && !(kind === "image" ? IMAGE_EXTS : VIDEO_EXTS).has(extOf(p.media.path))) return `payload.media is not a ${kind} upload`;
    if (kind === "video" && isStore(p.poster) && !IMAGE_EXTS.has(extOf(p.poster.path))) return "payload.poster must be an image upload";
    return null;
  }
  const bad: string[] = [];
  const walk = (v: unknown, at: string): void => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${at}[${i}]`));
    if (!v || typeof v !== "object") return;
    if (isStore(v) && !IMAGE_EXTS.has(extOf(v.path))) bad.push(at);
    for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k);
  };
  walk(p, "payload");
  return bad.length ? `${bad.join(", ")} must be an image upload` : null;
}
