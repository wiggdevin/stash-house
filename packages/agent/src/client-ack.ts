/**
 * Reading the browser's acknowledgement of a UI command (POST /agent/client-command).
 * Success is `{ ok: true, commandId, result?, revision? }`. Every failure is `{ ok: false, commandId, error, status, reason }`:
 * status "rejected" (nothing reached the browser), "cancelled" (the run ended), "timeout" (no ack in time; the change may
 * still land), "stale" (a newer command or the person's own navigation replaced it) or "failed" (the browser refused it or could not verify it).
 * A failure without a status comes from an older server and counts as "failed". Anything but `ok === true` is a failure.
 */
export type ClientAckStatus = "rejected" | "cancelled" | "timeout" | "stale" | "failed";
export interface ClientAckProblem { status: ClientAckStatus; reason?: string; error: string }

const STATUSES: ReadonlySet<string> = new Set(["rejected", "cancelled", "timeout", "stale", "failed"]);
const REASON = /^[a-z][a-z0-9_]{0,39}$/;
const ERROR_MAX = 300;
const HTTP_REASONS: Readonly<Record<number, string>> = { 400: "invalid_command", 403: "forbidden", 404: "run_not_live" };
const HINTS: Readonly<Record<ClientAckStatus, string>> = {
  rejected: "Nothing reached the browser.",
  cancelled: "The run ended before the browser answered.",
  timeout: "The browser did not answer in time and may still apply it later; check the page before you send it again.",
  stale: "A newer UI command or the person's own navigation replaced it before it was confirmed; check the page before you send it again.",
  failed: "The browser did not apply it or could not confirm it.",
};

const cleanError = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, ERROR_MAX);
  return s || null;
};

/** The failure in a client-command response, or null when the browser applied the command. */
export function clientAckProblem(httpStatus: number, body: unknown): ClientAckProblem | null {
  const b = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const httpOk = httpStatus >= 200 && httpStatus < 300;
  if (httpOk && b.ok === true) return null;
  const status: ClientAckStatus = typeof b.status === "string" && STATUSES.has(b.status)
    ? (b.status as ClientAckStatus)
    : httpOk ? "failed" : "rejected";
  const reason = typeof b.reason === "string" && REASON.test(b.reason) ? b.reason : httpOk ? undefined : HTTP_REASONS[httpStatus];
  const error = cleanError(b.error) ?? (httpOk ? "the browser did not confirm the command" : `HTTP ${httpStatus}`);
  return { status, ...(reason ? { reason } : {}), error };
}

/** Hints for reasons that say more than their status does. */
const REASON_HINTS: Readonly<Record<string, string>> = {
  redirected:
    "The server sent the page somewhere else (to sign in, say); the error says where the server sent it. Sending the same address again may be redirected the same way.",
};

export function clientAckErrorText(commandType: string, p: ClientAckProblem): string {
  const hint = (p.reason !== undefined ? REASON_HINTS[p.reason] : undefined) ?? HINTS[p.status];
  return `ui_command ${commandType} was not applied: ${p.error} (${p.reason ?? p.status}). ${hint}`;
}
