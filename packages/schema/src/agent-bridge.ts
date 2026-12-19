import { z } from "zod";

/**
 * Client-command acknowledgements. A command succeeds only on a positive ack after the browser has verified the
 * resulting state (route, filters, selection). Every other ending is a negative ack with a status and a reason, which
 * the agent tools surface as an error rather than a success.
 */

export const CLIENT_ACK_FAILURE_STATUSES = ["rejected", "cancelled", "timeout", "stale", "failed"] as const;
export const ClientAckFailureStatusSchema = z.enum(CLIENT_ACK_FAILURE_STATUSES);
export type ClientAckFailureStatus = z.infer<typeof ClientAckFailureStatusSchema>;

export const CLIENT_ACK_STATUSES = ["applied", ...CLIENT_ACK_FAILURE_STATUSES] as const;
export const ClientAckStatusSchema = z.enum(CLIENT_ACK_STATUSES);
export type ClientAckStatus = z.infer<typeof ClientAckStatusSchema>;

/** Reasons the bridge reports today. Reason is a snake_case token, so a new one does not break older readers. */
export const CLIENT_ACK_REASONS = [
  "invalid_command",
  "unsupported_command",
  "no_live_tab",
  "run_not_live",
  "wrong_actor",
  "superseded",
  "revision_mismatch",
  "navigation_mismatch",
  "filter_mismatch",
  "selection_mismatch",
  "target_not_found",
  "user_cancelled",
  "timed_out",
  "client_error",
] as const;
export type KnownClientAckReason = (typeof CLIENT_ACK_REASONS)[number];
export const ClientAckReasonSchema = z.string().regex(/^[a-z][a-z0-9_]{0,59}$/);
export const isKnownClientAckReason = (r: string): r is KnownClientAckReason => (CLIENT_ACK_REASONS as readonly string[]).includes(r);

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
  z.strictObject({ ok: z.literal(true), commandId: z.string(), status: z.literal("applied"), result: z.unknown().optional(), revision: z.number().int().nonnegative().optional() }),
  z.strictObject({
    ok: z.literal(false), commandId: z.string(), status: ClientAckFailureStatusSchema, reason: ClientAckReasonSchema,
    error: z.string().max(4000), revision: z.number().int().nonnegative().optional(),
  }),
]);
export type ClientCommandOutcome = z.infer<typeof ClientCommandOutcomeSchema>;
