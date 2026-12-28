import { sniffUpload } from "@stash/data";
import { isAnimatedImage } from "@stash/maker/motion-studio";
import type { UploadResponse } from "@stash/schema";
import { motionRoute, NO_STORE } from "@/agent-server/motion/http";
import { openMotionStore } from "@/agent-server/motion/state";
import { readUpload, storeUpload } from "@/app/api/uploads/store-upload";
import { notFound, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { signedMediaEnd, signedMediaUrl } from "@/lib/auth/signed-media";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects/[id]/media";
const refuse = (error: string) => Response.json({ error, code: "media" }, { status: 415, headers: NO_STORE });
/** Looks for a picture track by the handler type of an MP4 (12 bytes after the name of its box) or the codec of a WebM. */
function hasPicture(file: Uint8Array, ext: string): boolean {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (ext === "webm") return ["V_VP8", "V_VP9", "V_AV1"].some((codec) => bytes.includes(codec));
  for (let at = bytes.indexOf("hdlr"); at >= 0; at = bytes.indexOf("hdlr", at + 4)) if (bytes.toString("latin1", at + 12, at + 16) === "vide") return true;
  return false;
}
/** Stores a picture or a video for a slot. It is one of the workspace's uploads; one that no version names is swept like any other. */
export const POST = motionRoute(path, "POST", async (req, { params }: { params: Promise<{ id: string }> }) => {
  const scope = requestStoreScope(req);
  if (!openMotionStore(scope).project((await params).id)) return notFound("motion project not found");
  const file = await readUpload(req);
  if (file instanceof Response) return file;
  const type = sniffUpload(file);
  if (!type) return refuse("Use a JPEG, PNG, WebP or AVIF picture, or an MP4 or WebM video.");
  if (type.ext === "mov") return refuse("Many browsers cannot play a MOV file. Save it as MP4 or WebM and upload that.");
  if (type.kind === "image" && isAnimatedImage(file)) return refuse("An animated picture runs on its own clock and would not follow the piece. Save it as MP4 or WebM and use a video slot.");
  if (type.kind === "video" && !hasPicture(file, type.ext)) return refuse("There is no picture in this video. It may hold only sound. Choose another one.");
  const res = storeUpload(req, file);
  if (!res.ok) return res;
  const { media, kind } = (await res.json()) as UploadResponse;
  const ends = signedMediaEnd();
  return Response.json({ media, kind, url: signedMediaUrl(scope, media.path, ends), urlExpiresAt: ends * 1000 }, { status: 201, headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
