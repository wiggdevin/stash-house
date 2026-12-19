import { z } from "zod";
import { FETCH_LIMITS, FetchRefused, fetchPublicImage, takeFetchSlot, type FetchDeps } from "@/assistant-server/fetch-image";
import { badInput, readJson, rejectForeignCaller } from "@/library/server/http";
import { storeUpload } from "../store-upload";

export const OWNER_UI_SLOT = "owner-ui";
const SWITCHED_OFF = "saving by web address is switched off";
const BodySchema = z.strictObject({ url: z.string().min(1).max(FETCH_LIMITS.maxUrl) });

export function fromUrlHandler(deps: { fetch?: FetchDeps; switchedOn?: () => boolean } = {}) {
  const switchedOn = deps.switchedOn ?? (() => process.env.STASH_ASSISTANT_SAVE_URL === "1");
  return async (req: Request): Promise<Response> => {
    const denied = rejectForeignCaller(req);
    if (denied) return denied;
    if (!switchedOn()) return Response.json({ error: SWITCHED_OFF }, { status: 503 });
    const body = BodySchema.safeParse(await readJson(req));
    if (!body.success) return badInput('the body is {"url": "<http or https address>"}');
    const give = takeFetchSlot(OWNER_UI_SLOT);
    if (!give) return Response.json({ error: "two fetches are already running; wait for one to finish" }, { status: 429 });
    try {
      const image = await fetchPublicImage(body.data.url, deps.fetch);
      return storeUpload(req, image.bytes);
    } catch (e) {
      if (e instanceof FetchRefused) return Response.json({ error: e.message }, { status: e.status === 413 ? 413 : e.message.startsWith("not an image") ? 415 : 400 });
      throw e;
    } finally { give(); }
  };
}
