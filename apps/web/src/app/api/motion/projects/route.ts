import { MOTION_LOOKS_MAX } from "@stash/data";
import { MotionModeSchema } from "@stash/schema";
import { readForm } from "@/app/api/uploads/store-upload";
import { createMotionProject, videoKind, type MotionCreateEvent, type MotionVideoFrom } from "@/agent-server/motion/create";
import { motionRoute, NO_STORE } from "@/agent-server/motion/http";
import { MotionJobError } from "@/agent-server/motion/jobs";
import { listProjects } from "@/agent-server/motion/projects";
import { checkLook, MotionVideoError, type MotionVideo } from "@/agent-server/motion/sources";
import { AsyncQueue } from "@/agent-server/state";
import { ndjsonStream, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { sweepUploadsSometimes } from "@/library/server/upload-sweep";

export const dynamic = "force-dynamic";
const path = "/api/motion/projects", REQUEST_MAX = 8000;
export const GET = motionRoute(path, "GET", (req) => Response.json({ projects: listProjects(requestStoreScope(req)) }, { headers: NO_STORE }));
/**
 * A form with `request`, `mode` (recreate, the default, or original, which needs a request), up to four pictures as `look`, and the video as one of `file`, `item` (the id of an item of the
 * library or a board) and `url` (a link to a video file). The answer is one line of JSON for each step, and ends with the project or an error.
 * Whoever closes it before the end stops the measuring, and nothing is kept.
 */
export const POST = motionRoute(path, "POST", async (req) => {
  const scope = requestStoreScope(req), form = await readForm(req), no = (status: number, code: string, error: string) => Response.json({ error, code }, { status, headers: NO_STORE });
  if (form instanceof Response) return form.status === 413 ? no(413, "too_large", "This upload is over 200 MB. The video and the pictures for the look count together.") : form;
  const request = String(form.get("request") ?? "").trim(), sent = ["file", "item", "url"].flatMap((name) => form.getAll(name).map((value) => ({ name, value }))), pictures = form.getAll("look");
  const mode = MotionModeSchema.safeParse(form.get("mode") ?? "recreate").data;
  if (!mode) return no(400, "invalid", "A project is made to recreate the video or to make something original.");
  if (mode === "original" && !request) return no(400, "invalid", "Say what to make.");
  if (request.length > REQUEST_MAX) return no(400, "invalid", `The request is over ${REQUEST_MAX} characters.`);
  if (sent.length !== 1 || (sent[0]!.name === "file") === (typeof sent[0]!.value === "string") || !pictures.every((p) => p instanceof File)) return no(400, "invalid", "Send one video, as a file, an item or a link.");
  if (pictures.length > MOTION_LOOKS_MAX) return no(400, "invalid", `Add at most ${MOTION_LOOKS_MAX} pictures for the look.`);
  const { name, value } = sent[0]!, read = async (f: File): Promise<MotionVideo> => ({ bytes: new Uint8Array(await f.arrayBuffer()), name: f.name });
  let from: MotionVideoFrom, looks: MotionVideo[];
  try {
    looks = await Promise.all((pictures as File[]).map(read)); for (const look of looks) await checkLook(look.bytes);
    from = value instanceof File ? await read(value) : name === "item" ? { item: value as string } : { url: (value as string).trim() };
    if ("bytes" in from) videoKind(from.bytes);
  } catch (e) { if (e instanceof MotionVideoError) return no(415, e.code, e.message); throw e; }
  // Whoever left while the form was read has fired `abort` already, and a listener would never hear it.
  if (req.signal.aborted) return no(499, "cancelled", "The upload was cancelled.");
  sweepUploadsSometimes(scope);
  const quit = new AbortController(), events = new AsyncQueue<MotionCreateEvent>();
  void createMotionProject(scope, from, request, quit.signal, (e) => events.push(e), looks, mode)
    .then((project) => events.push({ type: "project", project }), (e: unknown) => {
      const known = e instanceof MotionVideoError ? e.code : e instanceof MotionJobError ? e.reason : null;
      if (!known) console.error("[motion] a project could not be made:", e instanceof Error ? e.name : typeof e);
      events.push({ type: "error", message: known ? (e as Error).message : "The project could not be made. Try again.", code: known ?? "internal" });
    }).finally(() => events.end());
  return ndjsonStream(req, events, () => quit.abort());
});
export const OPTIONS = scopedOptions(path);
