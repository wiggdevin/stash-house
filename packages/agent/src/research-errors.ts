import { ResearchSourceIdSchema, type ResearchSourceId } from "@stash/schema";
import { inputDetail } from "./errors";
import { clipError } from "./place-outcomes";

type Json = Record<string, unknown>;
const NAME = /^[a-z][a-z0-9_.-]{0,59}$/;

/**
 * The research route's refusal as the agent reads it: the route's own message (with a bad input's detail), then
 * whether the same call can work later (only when the route says `retryable: true`) and, when the route says
 * `changed: false`, that nothing was saved, then the route's fields as JSON. Unknown or malformed fields are left out
 * rather than guessed; an older route without `retryable` counts as not retryable.
 */
export function researchErrorText(tool: "research_web" | "save_web_asset", httpStatus: number, body: unknown): string {
  const b: Json = body && typeof body === "object" && !Array.isArray(body) ? (body as Json) : {};
  const error = typeof b.error === "string" && b.error.trim() ? clipError(b.error) : `HTTP ${httpStatus}`;
  const why = httpStatus === 400 && b.detail !== undefined ? inputDetail(b.detail) : "";
  const remote = b.remoteStatus;
  const detail = {
    status: httpStatus,
    code: typeof b.code === "string" && NAME.test(b.code) ? b.code : null,
    retryable: b.retryable === true,
    ...(typeof remote === "number" && Number.isInteger(remote) && remote >= 100 && remote <= 599 ? { remoteStatus: remote } : {}),
    ...(typeof b.reason === "string" && NAME.test(b.reason) ? { reason: b.reason } : {}),
    ...(b.changed === false ? { changed: false } : {}),
  };
  const hint = (detail.retryable
    ? "The source was busy, slow or unreachable; the same call may work if sent again later."
    : "Sending the same call again will fail the same way.") + (b.changed === false ? " Nothing was saved." : "");
  return `${tool} failed (HTTP ${httpStatus}): ${error.replace(/[.\s]+$/, "")}${why ? ` (${why})` : ""}. ${hint} ${JSON.stringify(detail)}`;
}

/**
 * The sources a search can try again: those the route reported as failed with `retryable: true`, as canonical ids,
 * each once, in the route's order. Malformed entries are skipped.
 */
export function retryableResearchSources(body: unknown): ResearchSourceId[] {
  const failed = (body as { sources?: { failed?: unknown } } | null)?.sources?.failed;
  if (!Array.isArray(failed)) return [];
  const out: ResearchSourceId[] = [];
  for (const f of failed) {
    if (!f || typeof f !== "object" || (f as Json).retryable !== true) continue;
    const id = ResearchSourceIdSchema.safeParse((f as Json).source);
    if (id.success && !out.includes(id.data)) out.push(id.data);
  }
  return out;
}
