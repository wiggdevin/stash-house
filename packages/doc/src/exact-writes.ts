import * as Y from "yjs";
import { fromBase64, toBase64 } from "lib0/buffer";

/**
 * The sync server's exact-write protocol, shared by the server and the peers that use it, so the strings live in one
 * place. A writer that connects with `?stash_exact=removals` (the agent's canvas peer) or `?stash_exact=restores` (the
 * undo route's canvas peer) asks the server to refuse any write of its that was made on a canvas older than the one the
 * server holds, in the nodes it touches and the groups, frames and members they depend on. Right before each update it
 * sends the state it made that update on, as a stateless message (exactBaseMessage). The server keeps that base for the
 * connection's next sync message only. A refusal closes the connection with code 4409 and the reason below, and stores
 * nothing.
 */
export const EXACT_PARAM = "stash_exact";
export const EXACT_REMOVALS = "removals";
export const EXACT_RESTORES = "restores";
export type ExactWrites = typeof EXACT_REMOVALS | typeof EXACT_RESTORES;
export const EXACT_REFUSED_CODE = 4409;
export const STALE_REMOVAL_REASON = "Canvas removal refused";
export const RESTORE_REFUSED_REASON = "Canvas restore refused";
export const EXACT_BASE_PREFIX = "stash_exact_base:";

/** The stateless message that names the state an exact writer's next update was made on (its Y.encodeStateVector). */
export const exactBaseMessage = (stateVector: Uint8Array): string => EXACT_BASE_PREFIX + toBase64(stateVector);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/** The state vector an exact base message carries, or null when the payload is not one or does not decode. */
export function readExactBase(payload: string): Uint8Array | null {
  if (!payload.startsWith(EXACT_BASE_PREFIX)) return null;
  const text = payload.slice(EXACT_BASE_PREFIX.length);
  if (!text || !BASE64.test(text)) return null;
  try {
    const sv = fromBase64(text);
    Y.decodeStateVector(sv);
    return sv;
  } catch { return null; }
}
