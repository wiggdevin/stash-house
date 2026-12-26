import { appPath } from "@stash/schema";

/** Picture files browsers and image providers do not read. The server turns them into a JPEG or PNG before they are added. */
export const CONVERT_ACCEPT = "image/heic,image/heif,image/tiff,image/bmp,.heic,.heif,.tif,.tiff,.bmp";
const TYPES = /^image\/(heic|heif|tiff|bmp|x-ms-bmp)$/i, NAMES = /\.(heic|heif|tiff?|bmp)$/i;
/** By type, or by name when the browser gives no useful type (many do not know HEIC). */
export const needsConvert = (file: File): boolean =>
  TYPES.test(file.type) || ((!file.type || file.type === "application/octet-stream") && NAMES.test(file.name));

/** The file itself, or a JPEG or PNG copy of one in a format that has to be converted. */
export async function readablePicture(file: File, signal?: AbortSignal): Promise<File> {
  if (!needsConvert(file)) return file;
  const body = new FormData();
  body.set("file", file);
  const res = await fetch(appPath("/api/uploads/convert"), { method: "POST", body, signal });
  if (!res.ok) {
    const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
    throw new Error(`Could not convert ${file.name || "that picture"}: ${typeof said === "string" ? said : res.statusText || res.status}.`);
  }
  const made = await res.blob(), type = made.type === "image/png" ? "image/png" : "image/jpeg";
  return new File([made], `${file.name.replace(/\.[^.]*$/, "") || "picture"}.${type === "image/png" ? "png" : "jpg"}`, { type, lastModified: file.lastModified });
}
