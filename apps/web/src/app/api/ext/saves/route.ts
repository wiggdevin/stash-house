import { badInput, requestStoreScope, scopedOptions } from "@/lib/api-kit";
import { readCapped } from "@/library/server/http";
import { extRoute } from "@/ext-server/guard";
import { EXT_LIMITS, ExtSaveError, findBySaveId, FORM_OVERHEAD, quotaLeft, REPLAY_HEADER, SaveMetaSchema, saveFromExtension, takeSaveSlot } from "@/ext-server/saves";

export const dynamic = "force-dynamic";
const path = "/api/ext/saves";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const statusJson = (error: string, status: number) => Response.json({ error }, { status });

export const POST = extRoute(path, "POST", "saves:create", async (req, credential) => {
  if (!takeSaveSlot(credential.id)) return statusJson("too many saves; try again in a minute", 429);
  const scope = requestStoreScope(req), replayId = req.headers.get(REPLAY_HEADER);
  if (replayId !== null) {
    if (!UUID.test(replayId)) return badInput(`${REPLAY_HEADER} must be a uuid`);
    const seen = findBySaveId(scope, credential.id, replayId);
    if (seen) return Response.json({ item: seen, saves: [] }, { status: 200 });
  }
  const left = quotaLeft(scope, credential.id);
  if (left <= 0) return statusJson("daily upload quota used; try again tomorrow", 429);
  const cap = Math.min(EXT_LIMITS.bodyMax, left + FORM_OVERHEAD);
  const overCap = () => (cap < EXT_LIMITS.bodyMax ? statusJson("daily upload quota used; try again tomorrow", 429) : statusJson("file too large", 413));
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= cap)) return overCap();
  const raw = await readCapped(req, cap);
  if (!raw) return overCap();
  let form: FormData;
  try { form = await new Response(raw as Uint8Array<ArrayBuffer>, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData(); }
  catch { return badInput("expected multipart/form-data with a meta field"); }
  const extra = [...new Set([...form.keys()].filter((k) => k !== "meta" && k !== "file"))];
  if (extra.length) return badInput(`unexpected fields: ${extra.join(", ")}`);
  const metaRaw = form.get("meta");
  if (typeof metaRaw !== "string") return badInput("meta is required");
  let metaJson: unknown;
  try { metaJson = JSON.parse(metaRaw); } catch { return badInput("meta is not JSON"); }
  const parsed = SaveMetaSchema.safeParse(metaJson);
  if (!parsed.success) return badInput(parsed.error.issues);
  if (replayId !== null && replayId.toLowerCase() !== parsed.data.clientSaveId.toLowerCase()) return badInput(`${REPLAY_HEADER} does not match meta.clientSaveId`);
  const file = form.get("file");
  if (file !== null && !(file instanceof Blob)) return badInput("file must be a file");
  try {
    const out = saveFromExtension(scope, credential, parsed.data, file ? new Uint8Array(await file.arrayBuffer()) : null);
    return Response.json({ item: out.item, saves: out.saves }, { status: out.already ? 200 : 201 });
  } catch (e) { if (e instanceof ExtSaveError) return statusJson(e.message, e.status); throw e; }
});
export const OPTIONS = scopedOptions(path);
