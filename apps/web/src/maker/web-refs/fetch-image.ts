import { sniffUpload } from "@stash/data";
import { inspectImage } from "@/agent-server/providers/types";
import { ASSETS_HOST, readCapped, thumbnailUrl, THUMB_PATH, USER_AGENT } from "./awwwards";

export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export class ImageFetchError extends Error {}

export async function fetchScreenshot(thumbPath: string, size: 440 | 880, fetchFn: typeof fetch = (...a) => fetch(...a)) {
  if (!THUMB_PATH.test(thumbPath)) throw new ImageFetchError("not an Awwwards thumbnail path");
  const url = new URL(thumbnailUrl(thumbPath, size));
  if (url.protocol !== "https:" || url.hostname !== ASSETS_HOST || url.port || url.username) throw new ImageFetchError("not the Awwwards image host");
  let res: Response;
  try {
    res = await fetchFn(url.toString(), { headers: { "user-agent": USER_AGENT, accept: "image/*" }, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw new ImageFetchError(`could not reach the Awwwards image host (${e instanceof Error ? e.name : "error"})`);
  }
  const fail = async (msg: string): Promise<never> => {
    await res.body?.cancel().catch(() => {});
    throw new ImageFetchError(msg);
  };
  if (res.status >= 300 && res.status < 400) return fail("the image host redirected; redirects are refused");
  if (!res.ok) return fail(`HTTP ${res.status} from the image host`);
  if (res.url && new URL(res.url).hostname !== ASSETS_HOST) return fail("the image came from another host");
  const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!TYPES.has(type)) return fail("the image host sent something that is not a jpeg, png or webp image");
  let bytes: Uint8Array;
  try {
    bytes = await readCapped(res, IMAGE_MAX_BYTES);
  } catch (e) {
    throw new ImageFetchError(e instanceof Error ? e.message : "could not read the image");
  }
  const sniffed = sniffUpload(bytes);
  if (!sniffed || sniffed.mime !== type || (sniffed.ext !== "jpg" && sniffed.ext !== "png" && sniffed.ext !== "webp")) {
    throw new ImageFetchError("the image bytes do not match their type");
  }
  const info = inspectImage(bytes);
  if (!info || info.mime !== type) throw new ImageFetchError("the image is incomplete or has no usable size");
  return { bytes, mime: info.mime, ext: sniffed.ext, width: info.width, height: info.height };
}
