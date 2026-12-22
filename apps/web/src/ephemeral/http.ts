import { badInput, readCapped } from "@/library/server/http";
import { EPHEMERAL_MAX_BYTES, EphemeralExpired, EphemeralRefused, expiredBody, putEphemeral, removeEphemeral, type EphemeralInfo, type EphemeralScope } from "./media";

export const EPHEMERAL_BODY_MAX = EPHEMERAL_MAX_BYTES + 64 * 1024;
const tooLarge = () => Response.json({ error: `image too large (at most ${EPHEMERAL_MAX_BYTES / 1024 / 1024} MB)` }, { status: 413 });

/** A multipart body with one `file` field, read under the cap before it is parsed. Same reader as /api/uploads. */
export async function readImageForm(req: Request): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; res: Response }> {
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= EPHEMERAL_BODY_MAX)) return { ok: false, res: tooLarge() };
  const raw = await readCapped(req, EPHEMERAL_BODY_MAX);
  if (!raw) return { ok: false, res: tooLarge() };
  let form: FormData;
  try { form = await new Response(raw as Uint8Array<ArrayBuffer>, { headers: { "content-type": req.headers.get("content-type") ?? "" } }).formData(); }
  catch { return { ok: false, res: badInput("expected multipart/form-data with a file field") }; }
  const file = form.get("file");
  if (!(file instanceof Blob)) return { ok: false, res: badInput("file is required") };
  if (file.size > EPHEMERAL_MAX_BYTES) return { ok: false, res: tooLarge() };
  return { ok: true, bytes: new Uint8Array(await file.arrayBuffer()) };
}

/** A raw image body (content-type image/*), read under the cap. For clients that send bytes, not a form. */
export async function readImageBody(req: Request): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; res: Response }> {
  if (!/^image\/[a-z0-9.+-]+$/i.test((req.headers.get("content-type") ?? "").split(";")[0]!.trim())) return { ok: false, res: badInput("send the image bytes with an image/* content-type") };
  const declared = req.headers.get("content-length");
  if (declared !== null && !(Number(declared) <= EPHEMERAL_MAX_BYTES)) return { ok: false, res: tooLarge() };
  const raw = await readCapped(req, EPHEMERAL_MAX_BYTES);
  if (!raw) return { ok: false, res: tooLarge() };
  if (!raw.byteLength) return { ok: false, res: badInput("the image is empty") };
  return { ok: true, bytes: raw };
}

/** Maps the service's errors to their one response shape each; anything else is rethrown. */
export function ephemeralErrorResponse(e: unknown): Response {
  if (e instanceof EphemeralExpired) return Response.json(expiredBody(), { status: 410, headers: { "cache-control": "no-store" } });
  if (e instanceof EphemeralRefused) return Response.json({ error: e.message }, { status: e.status, headers: { "cache-control": "no-store" } });
  throw e;
}

export const publicInfo = (i: EphemeralInfo) => ({ mime: i.mime, bytes: i.bytes, width: i.width, height: i.height, expiresAt: new Date(i.expiresAt).toISOString() });

const LIVE_KEY = Symbol.for("stash.ephemeral.live-queries");
const liveQueries = (): Map<string, string[]> => ((globalThis as typeof globalThis & { [LIVE_KEY]?: Map<string, string[]> })[LIVE_KEY] ??= new Map());
/**
 * Holds a query image for one connection (an assistant or the browser extension), keeping at most `cap` of its query
 * images alive: the oldest goes once the new one is held (a refused image never costs a live one), so one connection never fills the owner's own room for query images.
 */
export function holdQueryFor(scope: EphemeralScope, connectionId: string, bytes: Uint8Array, cap: number): EphemeralInfo {
  const held = putEphemeral(scope, "query", bytes), mine = liveQueries().get(connectionId) ?? [];
  mine.push(held.handle);
  while (mine.length > cap) removeEphemeral(scope, mine.shift(), "query");
  liveQueries().set(connectionId, mine);
  return held;
}
