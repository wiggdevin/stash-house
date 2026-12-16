/**
 * POST /api/uploads/from-url (Spec 3E), body `{ "url": "<http or https address>" }`: the server fetches one public image
 * with the assistant fetcher and stores it exactly as POST /api/uploads stores a picked image (same answer, 201).
 *
 * Order: the file route's foreign-caller guard → the switch (`STASH_ASSISTANT_SAVE_URL=1`, else 503) → the body →
 * one of 2 owner-UI fetch slots (else 429; always given back) → the fetch → the store. A refused fetch stores nothing
 * and answers its own fixed text: too large 413, not an image 415, any other refusal 400. The remote body, headers and
 * redirect targets are never returned or logged.
 */
import { z } from "zod";
import { FETCH_LIMITS, FetchRefused, fetchPublicImage, takeFetchSlot, type FetchDeps } from "@/assistant-server/fetch-image";
import { badInput, readJson, rejectForeignCaller } from "@/library/server/http";
import { storeUpload } from "../store-upload";

/** The fetch-slot key of the owner's own pages (2 at once, shared with nothing else). */
export const OWNER_UI_SLOT = "owner-ui";
export const SWITCHED_OFF = "saving by web address is switched off";
const BodySchema = z.strictObject({ url: z.string().min(1).max(FETCH_LIMITS.maxUrl) });

export interface FromUrlDeps {
  fetch?: FetchDeps;
  /** Default: `STASH_ASSISTANT_SAVE_URL === "1"`, read on each request. */
  switchedOn?: () => boolean;
}

function refusalStatus(e: FetchRefused): 400 | 413 | 415 {
  if (e.status === 413) return 413;
  if (e.message.startsWith("not an image")) return 415;
  return 400;
}

export function fromUrlHandler(deps: FromUrlDeps = {}) {
  const switchedOn = deps.switchedOn ?? (() => process.env.STASH_ASSISTANT_SAVE_URL === "1");
  return async (req: Request): Promise<Response> => {
    const denied = rejectForeignCaller(req);
    if (denied) return denied;
    if (!switchedOn()) return Response.json({ error: SWITCHED_OFF }, { status: 503 });
    const body = BodySchema.safeParse(await readJson(req));
    if (!body.success) return badInput("the body is {\"url\": \"<http or https address>\"}");
    const give = takeFetchSlot(OWNER_UI_SLOT);
    if (!give) return Response.json({ error: "two fetches are already running; wait for one to finish" }, { status: 429 });
    try {
      let image: Awaited<ReturnType<typeof fetchPublicImage>>;
      try {
        image = await fetchPublicImage(body.data.url, deps.fetch);
      } catch (e) {
        if (e instanceof FetchRefused) return Response.json({ error: e.message }, { status: refusalStatus(e) });
        throw e;
      }
      return storeUpload(req, image.bytes);
    } finally {
      give();
    }
  };
}
