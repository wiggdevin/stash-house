import { z } from "zod";

/**
 * Client-command acknowledgements. A command succeeds only on a positive ack from the browser tab; for a navigation
 * that means the tab has pushed it, not that it has checked where the page ended up. Every other ending is a negative
 * ack with a status and a reason, which the agent tools surface as an error rather than a success.
 */

export const CLIENT_ACK_FAILURE_STATUSES = ["rejected", "cancelled", "timeout", "stale", "failed"] as const;
export const ClientAckFailureStatusSchema = z.enum(CLIENT_ACK_FAILURE_STATUSES);
export type ClientAckFailureStatus = z.infer<typeof ClientAckFailureStatusSchema>;

export const CLIENT_ACK_STATUSES = ["applied", ...CLIENT_ACK_FAILURE_STATUSES] as const;
export const ClientAckStatusSchema = z.enum(CLIENT_ACK_STATUSES);
export type ClientAckStatus = z.infer<typeof ClientAckStatusSchema>;

/** Reasons set by the server when it cannot deliver or finish a command. */
export const CLIENT_ACK_SERVER_REASONS = ["invalid_command", "run_not_live", "forbidden", "push_failed", "run_ended", "timeout"] as const;
/**
 * Reasons a browser tab sends with a negative ack. navigation_mismatch, filters_mismatch, item_not_open,
 * modal_still_open, superseded and redirected are sent only by the navigation verifier, which is in its own PR; the
 * simple bridge never sends them, and the server and agent accept them unchanged.
 */
export const CLIENT_ACK_BROWSER_REASONS = [
  "invalid_href", "navigation_mismatch", "filters_mismatch", "item_not_open", "modal_still_open", "superseded", "no_handler",
  "handler_timeout", "preview_not_found", "preview_timeout", "preview_failed", "unavailable", "client_error",
  /** the command's deadline passed before the tab could run it */
  "expired",
  /** a newer command, navigation or tab took the command's place before it ran */
  "displaced",
  /** the tab is now in another workspace (or canvas) than the one the command was issued for */
  "workspace_mismatch",
  /** the server redirected the command's navigation (to sign in, say); the page is at the address it went to instead */
  "redirected",
] as const;
export const CLIENT_ACK_REASONS = [...CLIENT_ACK_SERVER_REASONS, ...CLIENT_ACK_BROWSER_REASONS] as const;
export type KnownClientAckReason = (typeof CLIENT_ACK_REASONS)[number];
/** A reason is a snake_case token, so a reason added later does not break older readers. */
export const ClientAckReasonSchema = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/);
export const isKnownClientAckReason = (r: string): r is KnownClientAckReason => (CLIENT_ACK_REASONS as readonly string[]).includes(r);

const REJECTED_REASONS: ReadonlySet<string> = new Set(["invalid_command", "run_not_live", "forbidden", "push_failed"]);
/**
 * The failure status a reason implies: rejected, cancelled (run_ended), timeout (timeout, expired), stale (superseded,
 * displaced) or failed (everything else, workspace_mismatch included).
 */
export function clientAckStatusFor(reason: string): ClientAckFailureStatus {
  if (REJECTED_REASONS.has(reason)) return "rejected";
  if (reason === "run_ended") return "cancelled";
  if (reason === "timeout" || reason === "expired") return "timeout";
  if (reason === "superseded" || reason === "displaced") return "stale";
  return "failed";
}

/**
 * Where a client command was issued: the run's workspace and, for a canvas run, its canvas (null for a library run).
 * A tab refuses a command whose origin is not the workspace (and canvas) it shows, instead of acting on another one.
 */
export const ClientCommandOriginSchema = z.strictObject({
  workspaceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  canvasId: z.string().min(1).max(120).nullable(),
});
export type ClientCommandOrigin = z.infer<typeof ClientCommandOriginSchema>;

/** Body of POST /api/agent/client-ack. `status` and `reason` are optional so older browser tabs keep working. */
export const ClientCommandAckBodySchema = z.strictObject({
  commandId: z.string().trim().min(1).max(120),
  ok: z.boolean(),
  status: ClientAckStatusSchema.optional(),
  reason: ClientAckReasonSchema.optional(),
  result: z.unknown().optional(),
  error: z.string().max(4000).optional(),
  revision: z.number().int().nonnegative().optional(),
}).refine((v) => v.status === undefined || (v.status === "applied") === v.ok, { message: "status must agree with ok" });
export type ClientCommandAckBody = z.infer<typeof ClientCommandAckBodySchema>;

/** What a dispatched command resolves to, positive or negative. */
export const ClientCommandOutcomeSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true), commandId: z.string(), status: z.literal("applied").optional(), result: z.unknown().optional(),
    error: z.string().max(4000).optional(), revision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ok: z.literal(false), commandId: z.string(), status: ClientAckFailureStatusSchema, reason: ClientAckReasonSchema,
    error: z.string().max(4000), result: z.unknown().optional(), revision: z.number().int().nonnegative().optional(),
  }),
]);
export type ClientCommandOutcome = z.infer<typeof ClientCommandOutcomeSchema>;
