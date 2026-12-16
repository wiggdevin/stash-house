/**
 * Save one image by its web address to the owner's library (Spec 3A, D6 and D7), for a `saves:create` connection.
 *
 * Order: switched on (else 503) → strict body → user board exists (else 404) → the replay claim (before any quota or
 * fetch) → today's save count → a fetch slot → a 25 MiB reservation against the 2 GB day → the fetch (outside any
 * transaction) → the upload file → one commit transaction (token still live, board still there, item, board save,
 * claim finished, day save counter, the unused part of the reservation given back against its own day). Any failure
 * after the claim and before the commit deletes the file, gives back the reservation and releases the claim (each step
 * runs even when another throws) and gives the fetch slot back; after the commit nothing undoes it.
 */
import { createHash } from "node:crypto";
import { HttpUrlSchema, unreviewedRights, type StashItem } from "@stash/schema";
import {
  ASSISTANT_CLAIM_STALE_MS,
  assistantUsageToday,
  buildUserItem,
  claimAssistantSave,
  completeAssistantClaim,
  countAssistantSave,
  deleteUploads,
  releaseAssistantClaim,
  releaseCredentialBytes,
  reserveCredentialBytes,
  saveUpload,
  touchCredential,
  type Credential,
  type Store,
} from "@stash/data";
import { z } from "zod";
import { ASSISTANT_LIMITS } from "./guard";
import { FETCH_LIMITS, FetchRefused, fetchPublicImage, takeFetchSlot, type FetchDeps } from "./fetch-image";

export const ASSISTANT_SOURCE = "assistant";
/** Shared with the Saver: one token may download 2 GB a UTC day. */
export const ASSISTANT_DAILY_BYTES = 2 * 1024 * 1024 * 1024;

export const SaveBodySchema = z.strictObject({
  url: z.string().min(1).max(FETCH_LIMITS.maxUrl),
  boardId: z.string().min(1).max(200).optional(),
  title: z.string().max(200).optional(),
  pageUrl: HttpUrlSchema.optional(),
});
export type SaveBody = z.infer<typeof SaveBodySchema>;

export type SaveResult = { status: 200 | 201; body: { id: string; href: string; boardId: string | null; duplicate: boolean } } | { status: number; body: { error: string; resetAt?: string } };
const fail = (status: number, error: string, extra: { resetAt?: string } = {}): SaveResult => ({ status, body: { error, ...extra } });
const ok = (status: 200 | 201, id: string, boardId: string | null, duplicate: boolean): SaveResult => ({ status, body: { id, href: `/i/${encodeURIComponent(id)}`, boardId, duplicate } });
const nextUtcDay = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

/** The replay key: sha256 of the credential, the normalised URL and the board (or ""). */
export function saveKey(credentialId: string, url: string, boardId: string | undefined): string | null {
  let normal: string;
  try {
    const u = new URL(url);
    u.hash = "";
    normal = u.toString();
  } catch {
    return null;
  }
  return createHash("sha256").update(JSON.stringify([credentialId, normal, boardId ?? ""])).digest("hex");
}

function titleOf(body: SaveBody, finalUrl: string): string {
  const given = body.title?.replace(/\s+/g, " ").trim().slice(0, 120);
  if (given) return given;
  const u = new URL(finalUrl);
  const raw = u.pathname.split("/").filter(Boolean).at(-1) ?? "";
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // A literal `%` that is not an escape (`100%off.png`): keep the name as it came.
  }
  const last = name.slice(0, 60);
  return last ? `${u.hostname} · ${last}` : u.hostname;
}

class CommitRefused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One cleanup step: a throw is logged and does not stop the next step or replace the save's own error. */
function cleanup(step: string, run: (() => void) | null): void {
  if (!run) return;
  try {
    run();
  } catch (e) {
    console.warn("assistant save: cleanup step failed", { step, detail: e instanceof Error ? e.message : String(e) });
  }
}

export interface SaveDeps {
  fetch?: FetchDeps;
  now?: () => Date;
  switchedOn?: boolean;
  /** Test seam: the byte counter (defaults to the data layer's). */
  bytes?: { reserve: typeof reserveCredentialBytes; release: typeof releaseCredentialBytes };
}

export async function saveImageUrl(store: Store, credential: Credential, input: unknown, deps: SaveDeps = {}): Promise<SaveResult> {
  const now = deps.now ?? (() => new Date());
  const bytes = deps.bytes ?? { reserve: reserveCredentialBytes, release: releaseCredentialBytes };
  if (!(deps.switchedOn ?? process.env.STASH_ASSISTANT_SAVE_URL === "1")) return fail(503, "saving by address is not switched on");
  const parsed = SaveBodySchema.safeParse(input);
  if (!parsed.success) return fail(400, "bad input: the body is {url, boardId?, title?, pageUrl?}");
  const body = parsed.data;
  const boardId = body.boardId ?? null;
  if (boardId !== null && store.getBoard(boardId)?.origin !== "user") return fail(404, "unknown user board; call list_boards and use a board of kind user");
  const key = saveKey(credential.id, body.url, body.boardId);
  if (!key) return fail(422, "the address is not a valid http or https URL");

  // The claim comes first: a repeat is answered before any quota or fetch.
  const claim = claimAssistantSave(store, credential.id, key, now());
  if (claim.state === "done") return ok(200, claim.itemId, boardId, true);
  if (claim.state === "busy") return fail(409, "this save is in progress");
  const release = () => releaseAssistantClaim(store, credential.id, key, claim.claimId);

  // From the claim on, every exit gives back what it took: the slot (finally, only when taken), and on a failure before
  // the commit the file, the reservation and the claim, each step on its own.
  let giveSlot: (() => void) | null = null;
  let reservedAt: Date | null = null;
  let written: string | null = null;
  try {
    const today = now();
    if (assistantUsageToday(store, credential.id, today).saves >= ASSISTANT_LIMITS.savesPerDay) {
      release();
      return fail(429, `limit reached: ${ASSISTANT_LIMITS.savesPerDay} saves a day`, { resetAt: nextUtcDay(today) });
    }
    giveSlot = takeFetchSlot(credential.id);
    if (!giveSlot) {
      release();
      return fail(429, "too many saves at once; wait for one to finish");
    }
    const at0 = now();
    if (!bytes.reserve(store, credential.id, FETCH_LIMITS.maxBytes, ASSISTANT_DAILY_BYTES, at0)) {
      release();
      return fail(429, "daily download quota used (2 GB)", { resetAt: nextUtcDay(at0) });
    }
    reservedAt = at0;
    const image = await fetchPublicImage(body.url, deps.fetch);
    const saved = saveUpload(image.bytes, store);
    written = saved.path;
    const at = now();
    const iso = at.toISOString();
    const item: StashItem = buildUserItem(
      { kind: "image", title: titleOf(body, image.finalUrl), payload: { media: { root: "store", path: saved.path }, width: image.width, height: image.height } },
      {
        now: iso,
        origin: {
          source: ASSISTANT_SOURCE,
          sourceUrl: body.url,
          sourceMeta: { method: "mcp", tokenId: credential.id, client: credential.name, pageUrl: body.pageUrl ?? null },
          rights: unreviewedRights(iso.slice(0, 10)),
        },
      },
    );
    store.transaction(() => {
      if (!touchCredential(store, credential.id, at)) throw new CommitRefused(401, "This connection is no longer valid.");
      if (boardId !== null && store.getBoard(boardId)?.origin !== "user") throw new CommitRefused(404, "unknown user board; call list_boards");
      store.putItem(item);
      if (boardId !== null) store.addSaves(boardId, [item.id]);
      if (!completeAssistantClaim(store, credential.id, key, claim.claimId, item.id, at)) throw new CommitRefused(409, "this save is in progress");
      if (!countAssistantSave(store, credential.id, ASSISTANT_LIMITS.savesPerDay, at)) throw new CommitRefused(429, `limit reached: ${ASSISTANT_LIMITS.savesPerDay} saves a day`);
      // The unused bytes go back in the same commit: one commit, or nothing.
      bytes.release(store, credential.id, FETCH_LIMITS.maxBytes - image.bytes.byteLength, at0);
    });
    return ok(201, item.id, boardId, false);
  } catch (error) {
    const file = written;
    const reservation = reservedAt;
    cleanup("delete the file", file ? () => deleteUploads([file], store) : null);
    cleanup("give back the reservation", reservation ? () => bytes.release(store, credential.id, FETCH_LIMITS.maxBytes, reservation) : null);
    cleanup("release the claim", release);
    if (error instanceof FetchRefused) return fail(error.status, error.message);
    if (error instanceof CommitRefused) return fail(error.status, error.message);
    throw error;
  } finally {
    giveSlot?.();
  }
}

/** For tests and docs: how long an unfinished claim blocks a repeat before it is taken over. */
export const SAVE_IN_PROGRESS_MS = ASSISTANT_CLAIM_STALE_MS;
