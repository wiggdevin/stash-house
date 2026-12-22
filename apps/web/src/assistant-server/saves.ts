import { createHash } from "node:crypto";
import { HttpUrlSchema, unreviewedRights, type StashItem } from "@stash/schema";
import { assistantUsageToday, buildUserItem, claimAssistantSave, completeAssistantClaim, countAssistantSave, deleteUploads, releaseAssistantClaim, readSmartBoard, releaseCredentialBytes, reserveCredentialBytes, saveUpload, touchCredential, type Credential, type Store } from "@stash/data";
import { z } from "zod";
import { ASSISTANT_LIMITS } from "./guard";
import { FETCH_LIMITS, FetchRefused, fetchPublicImage, takeFetchSlot, type FetchDeps } from "./fetch-image";

const ASSISTANT_DAILY_BYTES = 2 * 1024 * 1024 * 1024;
const SaveBodySchema = z.strictObject({ url: z.string().min(1).max(FETCH_LIMITS.maxUrl), boardId: z.string().min(1).max(200).optional(), title: z.string().max(200).optional(), pageUrl: HttpUrlSchema.optional() });
type SaveResult = { status: 200 | 201; body: { id: string; href: string; boardId: string | null; duplicate: boolean } } | { status: number; body: { error: string; resetAt?: string } };
const fail = (status: number, error: string, extra: { resetAt?: string } = {}): SaveResult => ({ status, body: { error, ...extra } });
const ok = (status: 200 | 201, id: string, boardId: string | null, duplicate: boolean): SaveResult => ({ status, body: { id, href: `/i/${encodeURIComponent(id)}`, boardId, duplicate } });
const SMART_BOARD = "this is a smart board, filled by its rule; call list_boards and use a board of kind user";
const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

export function saveKey(credentialId: string, url: string, boardId: string | undefined): string | null {
  try { const u = new URL(url); u.hash = ""; return createHash("sha256").update(JSON.stringify([credentialId, u.toString(), boardId ?? ""])).digest("hex"); }
  catch { return null; }
}
function titleOf(givenTitle: string | undefined, finalUrl: string): string {
  const given = givenTitle?.replace(/\s+/g, " ").trim().slice(0, 120);
  if (given) return given;
  const u = new URL(finalUrl), raw = u.pathname.split("/").filter(Boolean).at(-1) ?? "";
  let name = raw;
  try { name = decodeURIComponent(raw); } catch { /* literal % */ }
  const last = name.slice(0, 60);
  return last ? `${u.hostname} · ${last}` : u.hostname;
}
class CommitRefused extends Error { constructor(readonly status: number, message: string) { super(message); } }
const cleanup = (step: string, run: (() => void) | null) => {
  if (run) try { run(); } catch (e) { console.warn("assistant save: cleanup step failed", { step, detail: e instanceof Error ? e.message : String(e) }); }
};

export interface SaveDeps {
  fetch?: FetchDeps; now?: () => Date; switchedOn?: boolean;
  bytes?: { reserve: typeof reserveCredentialBytes; release: typeof releaseCredentialBytes };
}
export async function saveImageUrl(store: Store, credential: Credential, input: unknown, deps: SaveDeps = {}): Promise<SaveResult> {
  const now = deps.now ?? (() => new Date()), bytes = deps.bytes ?? { reserve: reserveCredentialBytes, release: releaseCredentialBytes };
  if (!(deps.switchedOn ?? process.env.STASH_ASSISTANT_SAVE_URL === "1")) return fail(503, "saving by address is not switched on");
  const parsed = SaveBodySchema.safeParse(input);
  if (!parsed.success) return fail(400, "bad input: the body is {url, boardId?, title?, pageUrl?}");
  const body = parsed.data, boardId = body.boardId ?? null;
  if (boardId !== null && store.getBoard(boardId)?.origin !== "user") return fail(404, "unknown user board; call list_boards and use a board of kind user");
  if (boardId !== null && readSmartBoard(store, boardId)) return fail(409, SMART_BOARD);
  const key = saveKey(credential.id, body.url, body.boardId);
  if (!key) return fail(422, "the address is not a valid http or https URL");
  const claim = claimAssistantSave(store, credential.id, key, now());
  if (claim.state === "done") return ok(200, claim.itemId, boardId, true);
  if (claim.state === "busy") return fail(409, "this save is in progress");
  const release = () => releaseAssistantClaim(store, credential.id, key, claim.claimId);
  let giveSlot: (() => void) | null = null, reservedAt: Date | null = null, written: string | null = null;
  try {
    const today = now();
    if (assistantUsageToday(store, credential.id, today).saves >= ASSISTANT_LIMITS.savesPerDay) { release(); return fail(429, `limit reached: ${ASSISTANT_LIMITS.savesPerDay} saves a day`, { resetAt: nextUtcDay(today) }); }
    giveSlot = takeFetchSlot(credential.id);
    if (!giveSlot) { release(); return fail(429, "too many saves at once; wait for one to finish"); }
    const at0 = now();
    if (!bytes.reserve(store, credential.id, FETCH_LIMITS.maxBytes, ASSISTANT_DAILY_BYTES, at0)) { release(); return fail(429, "daily download quota used (2 GB)", { resetAt: nextUtcDay(at0) }); }
    reservedAt = at0;
    const image = await fetchPublicImage(body.url, deps.fetch), saved = saveUpload(image.bytes, store);
    written = saved.path;
    const at = now(), iso = at.toISOString();
    const item: StashItem = buildUserItem(
      { kind: "image", title: titleOf(body.title, image.finalUrl), payload: { media: { root: "store", path: saved.path }, width: image.width, height: image.height } },
      { now: iso, origin: { source: "assistant", sourceUrl: body.url, sourceMeta: { method: "mcp", tokenId: credential.id, client: credential.name, pageUrl: body.pageUrl ?? null }, rights: unreviewedRights(iso.slice(0, 10)) } },
    );
    store.transaction(() => {
      if (!touchCredential(store, credential.id, at)) throw new CommitRefused(401, "This connection is no longer valid.");
      if (boardId !== null && store.getBoard(boardId)?.origin !== "user") throw new CommitRefused(404, "unknown user board; call list_boards");
      if (boardId !== null && readSmartBoard(store, boardId)) throw new CommitRefused(409, SMART_BOARD);
      store.putItem(item);
      if (boardId !== null) store.addSaves(boardId, [item.id]);
      if (!completeAssistantClaim(store, credential.id, key, claim.claimId, item.id, at)) throw new CommitRefused(409, "this save is in progress");
      if (!countAssistantSave(store, credential.id, ASSISTANT_LIMITS.savesPerDay, at)) throw new CommitRefused(429, `limit reached: ${ASSISTANT_LIMITS.savesPerDay} saves a day`);
      bytes.release(store, credential.id, FETCH_LIMITS.maxBytes - image.bytes.byteLength, at0);
    });
    return ok(201, item.id, boardId, false);
  } catch (error) {
    cleanup("delete the file", written ? () => deleteUploads([written!], store) : null);
    cleanup("give back the reservation", reservedAt ? () => bytes.release(store, credential.id, FETCH_LIMITS.maxBytes, reservedAt!) : null);
    cleanup("release the claim", release);
    if (error instanceof FetchRefused || error instanceof CommitRefused) return fail(error.status, error.message);
    throw error;
  } finally { giveSlot?.(); }
}
