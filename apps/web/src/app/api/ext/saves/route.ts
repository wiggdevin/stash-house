import { scopedRoute, scopedOptions } from "@/lib/auth/route-boundary";
import { requestStoreScope } from "@/lib/auth/context";
/**
 * POST /api/ext/saves (saves:create), multipart: `meta` (strict JSON, see SaveMetaSchema) and, for image and video,
 * `file`. Any other field, or `rights`/`owned`/`provenance`/`tags` in meta → 400. Every save is rights "unreviewed".
 * 201 `{item, saves}`; a repeated clientSaveId → 200 with the first item.
 *
 * Replays: the Saver also sends the clientSaveId as the `x-stash-client-save-id` header. When it names a save this token
 * already made, the original result is returned before the quota check and before any of the body is read, so a retry
 * after the day's quota is spent still gets its item (review: exhausted quota hid a valid replay). Without the header the
 * order is the old one (rate, quota, body). A header that does not match `meta.clientSaveId` → 400.
 */
import { badInput, guarded, readCapped } from "@/library/server/http";
import { authenticate } from "@/ext-server/guard";
import { EXT_LIMITS, ExtSaveError, findBySaveId, FORM_OVERHEAD, quotaLeft, REPLAY_HEADER, SaveMetaSchema, saveFromExtension, takeSaveSlot } from "@/ext-server/saves";

export const dynamic = "force-dynamic";
const tooLarge = () => Response.json({ error: "file too large" }, { status: 413 });
const tooMany = (error: string) => Response.json({ error }, { status: 429 });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handlePOST(req: Request) {
  const auth = authenticate(req, "saves:create");
  if ("response" in auth) return auth.response;
  // Rate and quota first: nothing of the body is read for a refused save.
  if (!takeSaveSlot(auth.credential.id)) return tooMany("too many saves; try again in a minute");
  const replayId = req.headers.get(REPLAY_HEADER);
  if (replayId !== null && !UUID.test(replayId)) return badInput(`${REPLAY_HEADER} must be a uuid`);
  if (replayId !== null) {
    const seen = findBySaveId(requestStoreScope(req), auth.credential.id, replayId);
    if (seen) return Response.json({ item: seen, saves: [] }, { status: 200 });
  }
  const left = quotaLeft(requestStoreScope(req), auth.credential.id);
  if (left <= 0) return tooMany("daily upload quota used; try again tomorrow");
  const bodyMax = EXT_LIMITS.bodyMax;
  const cap = Math.min(bodyMax, left + FORM_OVERHEAD);
  const overCap = () => (cap < bodyMax ? tooMany("daily upload quota used; try again tomorrow") : tooLarge());
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= cap)) return overCap();
  // The stream is cut at the cap whether or not a Content-Length was sent.
  const raw = await readCapped(req, cap);
  if (!raw) return overCap();
  let form: FormData;
  try {
    form = await new Response(raw as Uint8Array<ArrayBuffer>, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData();
  } catch {
    return badInput("expected multipart/form-data with a meta field");
  }
  const extra = [...form.keys()].filter((k) => k !== "meta" && k !== "file");
  if (extra.length) return badInput(`unexpected fields: ${[...new Set(extra)].join(", ")}`);
  const metaRaw = form.get("meta");
  if (typeof metaRaw !== "string") return badInput("meta is required");
  let metaJson: unknown;
  try {
    metaJson = JSON.parse(metaRaw);
  } catch {
    return badInput("meta is not JSON");
  }
  const parsed = SaveMetaSchema.safeParse(metaJson);
  if (!parsed.success) return badInput(parsed.error.issues);
  if (replayId !== null && replayId.toLowerCase() !== parsed.data.clientSaveId.toLowerCase()) return badInput(`${REPLAY_HEADER} does not match meta.clientSaveId`);
  const file = form.get("file");
  if (file !== null && !(file instanceof Blob)) return badInput("file must be a file");
  try {
    const out = saveFromExtension(requestStoreScope(req), auth.credential, parsed.data, file ? new Uint8Array(await file.arrayBuffer()) : null);
    return Response.json({ item: out.item, saves: out.saves }, { status: out.already ? 200 : 201 });
  } catch (e) {
    if (e instanceof ExtSaveError) return Response.json({ error: e.message }, { status: e.status });
    throw e;
  }
}

const POST = guarded(handlePOST);

const scopedPOST = scopedRoute("/api/ext/saves", "POST", POST);
export { scopedPOST as POST };

export const OPTIONS = scopedOptions("/api/ext/saves");
