import { appPath } from "@stash/schema";

/** Picture files browsers and image providers do not read. The server turns them into a JPEG or PNG before they are added. */
export const CONVERT_ACCEPT = "image/heic,image/heif,image/tiff,image/bmp,.heic,.heif,.tif,.tiff,.bmp";
/** The server converts nothing larger (CROP_MAX_SOURCE_BYTES). */
export const CONVERT_MAX_BYTES = 100 * 1024 * 1024;
const TYPES = /^image\/(heic|heif|tiff|x-tiff|bmp|x-bmp|x-ms-bmp)$/i, READ = /^(image\/(jpeg|png|webp|gif|avif)|video\/)/i, NAMES = /\.(heic|heif|tiff?|bmp)$/i;
/** By type, or by name when the type is missing or not one the app reads (many browsers do not know HEIC). */
export const needsConvert = (file: File): boolean =>
  TYPES.test(file.type) || (!READ.test(file.type) && NAMES.test(file.name));

/** One at a time: the server converts only a few at once and refuses the rest. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = last.then(work, work);
  last = next.catch(() => undefined);
  return next;
}

/** The file itself, or a JPEG or PNG copy of one in a format that has to be converted. */
export async function readablePicture(file: File, signal?: AbortSignal): Promise<File> {
  if (!needsConvert(file)) return file;
  if (file.size > CONVERT_MAX_BYTES) throw new Error(`Could not convert ${file.name || "that picture"}: pictures in this format can be up to 100 MB.`);
  const body = new FormData();
  body.set("file", file);
  const res = await inTurn(() => fetch(appPath("/api/uploads/convert"), { method: "POST", body, signal }));
  if (!res.ok) {
    const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
    throw new Error(`Could not convert ${file.name || "that picture"}: ${typeof said === "string" ? said : res.statusText || res.status}.`);
  }
  const made = await res.blob(), type = made.type;
  if (!made.size || (type !== "image/png" && type !== "image/jpeg")) throw new Error(`Could not convert ${file.name || "that picture"}. Try again.`);
  return new File([made], `${file.name.replace(/\.[^.]*$/, "") || "picture"}.${type === "image/png" ? "png" : "jpg"}`, { type, lastModified: file.lastModified });
}
