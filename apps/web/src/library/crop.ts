import { appPath, ItemResponseSchema, type ImageItem } from "@stash/schema";

export type SourceSize = { sourceWidth: number; sourceHeight: number };
export type Point = { x: number; y: number };
export type Box = Point & { width: number; height: number };
export const CROP_MIN_SIDE = 4;

const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max));

/** Map both edges independently, so a reverse drag and a forward drag select identical pixels. */
export function pixelAt(
  { clientX, clientY }: { clientX: number; clientY: number },
  rect: DOMRect,
  { sourceWidth, sourceHeight }: SourceSize,
): Point | null {
  if (!(rect.width > 0 && rect.height > 0)) return null;
  return {
    x: clamp(Math.round(((clientX - rect.left) / rect.width) * sourceWidth), sourceWidth),
    y: clamp(Math.round(((clientY - rect.top) / rect.height) * sourceHeight), sourceHeight),
  };
}

export function between(a: Point, b: Point): Box {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
}

export function initialBox({ sourceWidth, sourceHeight }: SourceSize): Box {
  const x = Math.floor(sourceWidth / 8);
  const y = Math.floor(sourceHeight / 8);
  return { x, y, width: sourceWidth - 2 * x, height: sourceHeight - 2 * y };
}

export function validBox({ x, y, width, height }: Box, { sourceWidth, sourceHeight }: SourceSize) {
  return [x, y, width, height, sourceWidth, sourceHeight].every(Number.isSafeInteger)
    && x >= 0 && y >= 0 && width >= CROP_MIN_SIDE && height >= CROP_MIN_SIDE
    && x + width <= sourceWidth && y + height <= sourceHeight;
}

export function adjust(box: Box, { sourceWidth, sourceHeight }: SourceSize, key: string, resize: boolean): Box {
  const dx = Number(key === "ArrowRight") - Number(key === "ArrowLeft");
  const dy = Number(key === "ArrowDown") - Number(key === "ArrowUp");
  const { x, y, width, height } = box;
  return resize
    ? { x, y, width: Math.max(CROP_MIN_SIDE, Math.min(sourceWidth - x, width + dx)), height: Math.max(CROP_MIN_SIDE, Math.min(sourceHeight - y, height + dy)) }
    : { ...box, x: clamp(x + dx, sourceWidth - width), y: clamp(y + dy, sourceHeight - height) };
}

export function cropOriginal({ provenance }: ImageItem) {
  const { origin, derivedFrom, sourceMeta } = provenance;
  return origin === "derived" && derivedFrom?.part === null && sourceMeta.crop ? derivedFrom.itemId : null;
}

export async function saveCrop(item: ImageItem, size: SourceSize, box: Box, boardId: string, signal: AbortSignal) {
  if (item.payload.media.root === "remote" || !validBox(box, size)) throw new Error("Choose a region of a local image.");
  const response = await fetch(appPath(`/api/items/${encodeURIComponent(item.id)}/crop`), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...box, ...size, sourceUpdatedAt: item.updatedAt, ...(boardId ? { boardId } : {}) }),
    signal,
  });
  const body: unknown = await response.json().catch(() => null);
  if (response.status !== 201) {
    throw new Error(body && typeof body === "object" && "error" in body && typeof body.error === "string"
      ? body.error : "Could not save the crop.");
  }
  const result = ItemResponseSchema.safeParse(body);
  const saved = result.success && result.data.item;
  if (!saved || saved.kind !== "image" || saved.id === item.id || cropOriginal(saved) !== item.id) {
    throw new Error("Could not confirm the saved crop. Check your library before trying again.");
  }
  return saved.id;
}
