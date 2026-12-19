import { randomBytes } from "node:crypto";
import { ClientCommandSchema, type ClientCommand, type StoreScope } from "@stash/schema";
import { liveRun } from "./state";

/**
 * Why a client command did not succeed. Only present when `ok` is false.
 * - `rejected`: the command never reached the browser.
 * - `cancelled`: the agent run ended while the command waited.
 * - `timeout`: no browser acknowledgement arrived in time (the UI change may still land later).
 * - `stale`: a newer UI command replaced this one before the browser could verify it.
 * - `failed`: the browser ran the command and refused it or could not verify the result.
 */
export type ClientCommandStatus = "rejected" | "cancelled" | "timeout" | "stale" | "failed";

/** Reasons the server assigns on its own. */
export const SERVER_FAILURE_REASONS = [
  "invalid_command",
  "run_not_live",
  "forbidden",
  "push_failed",
  "run_ended",
  "timeout",
] as const;

/**
 * Reasons the browser may report in a negative acknowledgement, sent as `result.reason` because the client-ack
 * route body is strict. Keep in step with CLIENT_ACK_REASONS in apps/web/src/agent-ui/client-bridge-ui.tsx.
 */
export const CLIENT_FAILURE_REASONS = [
  "invalid_href",
  "navigation_mismatch",
  "filters_mismatch",
  "item_not_open",
  "modal_still_open",
  "superseded",
  "no_handler",
  "handler_timeout",
  "preview_not_found",
  "preview_timeout",
  "preview_failed",
  "unavailable",
  "client_error",
] as const;

export type ClientCommandFailureReason =
  | (typeof SERVER_FAILURE_REASONS)[number]
  | (typeof CLIENT_FAILURE_REASONS)[number];

/**
 * What /api/agent/client-command returns. A success is exactly `{ ok: true, commandId, result?, revision? }`, as
 * before. Every failure adds `status` and `reason`; `error` stays the human-readable text and `result` may carry
 * the browser's details (untrusted), such as `{ reason, expected, actual }`.
 */
export interface ClientCommandResult {
  ok: boolean;
  commandId: string;
  result?: unknown;
  error?: string;
  revision?: number;
  status?: ClientCommandStatus;
  reason?: ClientCommandFailureReason;
}

export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
}

interface PendingCommand {
  readonly runId: string;
  readonly storeScope: StoreScope;
  readonly timer: NodeJS.Timeout;
  readonly detachAbort?: () => void;
  resolve(payload: ClientCommandResult): void;
}

function sameActor(a: StoreScope, b: StoreScope): boolean {
  return a.workspaceId === b.workspaceId && a.userId === b.userId;
}

const KEY = Symbol.for("stash.client-bridge");
const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 120_000;
const CLIENT_REASONS: ReadonlySet<string> = new Set(CLIENT_FAILURE_REASONS);

function pendingMap(): Map<string, PendingCommand> {
  const g = globalThis as typeof globalThis & { [KEY]?: Map<string, PendingCommand> };
  return (g[KEY] ??= new Map<string, PendingCommand>());
}

export function statusForReason(reason: ClientCommandFailureReason): ClientCommandStatus {
  switch (reason) {
    case "invalid_command":
    case "run_not_live":
    case "forbidden":
    case "push_failed":
      return "rejected";
    case "run_ended":
      return "cancelled";
    case "timeout":
      return "timeout";
    case "superseded":
      return "stale";
    default:
      return "failed";
  }
}

function failure(
  commandId: string,
  reason: ClientCommandFailureReason,
  error: string,
  extra?: { result?: unknown; revision?: number },
): ClientCommandResult {
  return {
    ok: false,
    commandId,
    error,
    status: statusForReason(reason),
    reason,
    ...(extra?.result !== undefined ? { result: extra.result } : {}),
    ...(extra?.revision !== undefined ? { revision: extra.revision } : {}),
  };
}

/** The browser's reason for a negative ack, if it named a known one. Anything else is a generic client error. */
function clientReason(result: unknown): ClientCommandFailureReason {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const reason = (result as { reason?: unknown }).reason;
    if (typeof reason === "string" && CLIENT_REASONS.has(reason)) return reason as ClientCommandFailureReason;
  }
  return "client_error";
}

function settlePending(commandId: string, result: ClientCommandResult): boolean {
  const map = pendingMap();
  const entry = map.get(commandId);
  if (!entry) return false;
  map.delete(commandId);
  clearTimeout(entry.timer);
  entry.detachAbort?.();
  entry.resolve(result);
  return true;
}

export function dispatchClientCommand(
  runId: string,
  command: ClientCommand,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  scope?: StoreScope,
): Promise<ClientCommandResult> {
  const commandId = `cmd_${randomBytes(12).toString("hex")}`;
  const parsed = ClientCommandSchema.safeParse(command);
  if (!parsed.success) {
    return Promise.resolve(failure(commandId, "invalid_command", "Invalid client command payload"));
  }
  const run = liveRun(runId);
  if (!run) {
    return Promise.resolve(failure(commandId, "run_not_live", "Agent run is not live"));
  }
  if (scope && !sameActor(run.storeScope, scope)) {
    return Promise.resolve(failure(commandId, "forbidden", "Agent run belongs to a different actor or workspace"));
  }

  const clampedTimeout = Number.isFinite(timeoutMs)
    ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutMs)))
    : DEFAULT_TIMEOUT_MS;

  return new Promise<ClientCommandResult>((resolve) => {
    const map = pendingMap();

    const signal = run.ended?.signal;
    if (signal?.aborted) {
      resolve(failure(commandId, "run_ended", "Agent run has ended"));
      return;
    }

    const timer = setTimeout(() => {
      settlePending(commandId, failure(commandId, "timeout", "Browser did not acknowledge client command in time"));
    }, clampedTimeout);
    timer.unref?.();

    let detachAbort: (() => void) | undefined;
    if (signal) {
      const onRunEnded = () => {
        settlePending(
          commandId,
          failure(commandId, "run_ended", "Agent run ended before browser acknowledged command"),
        );
      };
      signal.addEventListener("abort", onRunEnded, { once: true });
      detachAbort = () => signal.removeEventListener("abort", onRunEnded);
    }

    map.set(commandId, { runId, storeScope: run.storeScope, timer, detachAbort, resolve });

    try {
      run.push({ type: "client_command", commandId, command: parsed.data });
    } catch (e) {
      settlePending(
        commandId,
        failure(commandId, "push_failed", e instanceof Error ? e.message : "Failed to push client command"),
      );
    }
  });
}

/**
 * Settles a pending command with the browser's acknowledgement. Returns false, and changes nothing, for an unknown
 * or already settled command (a stale reply, such as one that arrives after the timeout) or for another actor.
 * Only an explicit `ok: true` counts as success.
 */
export function ackClientCommand(
  commandId: string,
  payload: ClientCommandAckPayload,
  scope?: StoreScope,
): boolean {
  if (!commandId || typeof commandId !== "string") return false;
  const entry = pendingMap().get(commandId);
  if (!entry) return false;
  if (scope && !sameActor(entry.storeScope, scope)) return false;
  if (payload?.ok === true) {
    return settlePending(commandId, {
      ok: true,
      commandId,
      ...(payload.result !== undefined ? { result: payload.result } : {}),
      ...(payload.error !== undefined ? { error: payload.error } : {}),
      ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
    });
  }
  const reason = clientReason(payload?.result);
  const error =
    typeof payload?.error === "string" && payload.error.trim() ? payload.error : "Browser reported the client command failed";
  return settlePending(
    commandId,
    failure(commandId, reason, error, {
      ...(payload?.result !== undefined ? { result: payload.result } : {}),
      ...(payload?.revision !== undefined ? { revision: payload.revision } : {}),
    }),
  );
}
