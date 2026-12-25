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
  const res = storeUpload(req, file);
  if (!res.ok) return res;
  const { media, kind } = (await res.json()) as UploadResponse;
  const ends = signedMediaEnd();
  return Response.json({ media, kind, url: signedMediaUrl(scope, media.path, ends), urlExpiresAt: ends * 1000 }, { status: 201, headers: NO_STORE });
});
export const OPTIONS = scopedOptions(path);
