import { randomBytes } from "node:crypto";
import {
  CLIENT_ACK_SERVER_REASONS,
  ClientAckReasonSchema,
  clientAckStatusFor,
  ClientCommandOriginSchema,
  ClientCommandSchema,
  type ClientAckFailureStatus,
  type ClientCommand,
  type ClientCommandOrigin,
  type StoreScope,
} from "@stash/schema";
import { liveRun, type LiveRun } from "./state";

type ServerReason = (typeof CLIENT_ACK_SERVER_REASONS)[number];

/**
 * What /api/agent/client-command returns: ClientCommandOutcome from @stash/schema. A success is exactly
 * `{ ok: true, commandId, result?, revision? }`, as before. Every failure adds `status` and `reason` (see
 * clientAckStatusFor); `error` stays the human-readable text and `result` may carry the browser's details (untrusted),
 * such as `{ reason, expected, actual }`.
 */
export interface ClientCommandResult {
  ok: boolean;
  commandId: string;
  result?: unknown;
  error?: string;
  revision?: number;
  status?: ClientAckFailureStatus;
  reason?: string;
}

/**
 * A browser acknowledgement. `reason` is new and optional: older tabs send it as `result.reason` or not at all.
 * A browser's `status` is not trusted; the server derives it from the reason.
 */
export interface ClientCommandAckPayload {
  ok: boolean;
  result?: unknown;
  error?: string;
  revision?: number;
  reason?: string;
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
const SERVER_REASONS: ReadonlySet<string> = new Set(CLIENT_ACK_SERVER_REASONS);
/** Most of the timeout the browser may spend before it must have answered; the rest covers delivery both ways. */
const MAX_DELIVERY_GRACE_MS = 2000;

/** The browser's budget for a command: a little under the server's own timeout, so its answer arrives first. */
export function browserBudgetMs(timeoutMs: number): number {
  return Math.max(1, timeoutMs - Math.min(MAX_DELIVERY_GRACE_MS, Math.floor(timeoutMs / 4)));
}

/** The run's workspace and canvas, or undefined when they cannot be sent as a valid origin. */
function originOf(run: LiveRun): ClientCommandOrigin | undefined {
  const canvasId = run.scope.startsWith("canvas:") ? run.scope.slice("canvas:".length) : null;
  const parsed = ClientCommandOriginSchema.safeParse({ workspaceId: run.storeScope.workspaceId, canvasId });
  return parsed.success ? parsed.data : undefined;
}
const MAX_ERROR_CHARS = 4000;

function pendingMap(): Map<string, PendingCommand> {
  const g = globalThis as typeof globalThis & { [KEY]?: Map<string, PendingCommand> };
  return (g[KEY] ??= new Map<string, PendingCommand>());
}

function failure(
  commandId: string,
  reason: string,
  error: string,
  extra?: { result?: unknown; revision?: number },
): ClientCommandResult {
  return {
    ok: false,
    commandId,
    error: error.slice(0, MAX_ERROR_CHARS),
    status: clientAckStatusFor(reason),
    reason,
    ...(extra?.result !== undefined ? { result: extra.result } : {}),
    ...(extra?.revision !== undefined ? { revision: extra.revision } : {}),
  };
}

const serverFailure = (commandId: string, reason: ServerReason, error: string) => failure(commandId, reason, error);

/**
 * The browser's reason for a negative ack: the top-level `reason`, else `result.reason` from older tabs. Any
 * well-formed snake_case token is kept, so a reason added later still reads; one the server reserves for itself
 * (timeout, run_ended, ...) or a malformed one becomes `client_error`, so a tab cannot claim a server status.
 */
function browserReason(payload: ClientCommandAckPayload): string {
  const result = payload?.result;
  const fromResult =
    result && typeof result === "object" && !Array.isArray(result) ? (result as { reason?: unknown }).reason : undefined;
  const raw = payload?.reason ?? fromResult;
  if (typeof raw !== "string" || !ClientAckReasonSchema.safeParse(raw).success || SERVER_REASONS.has(raw)) return "client_error";
  return raw;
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
    return Promise.resolve(serverFailure(commandId, "invalid_command", "Invalid client command payload"));
  }
  const run = liveRun(runId);
  if (!run) {
    return Promise.resolve(serverFailure(commandId, "run_not_live", "Agent run is not live"));
  }
  if (scope && !sameActor(run.storeScope, scope)) {
    return Promise.resolve(serverFailure(commandId, "forbidden", "Agent run belongs to a different actor or workspace"));
  }

  const clampedTimeout = Number.isFinite(timeoutMs)
    ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutMs)))
    : DEFAULT_TIMEOUT_MS;

  return new Promise<ClientCommandResult>((resolve) => {
    const map = pendingMap();

    const signal = run.ended?.signal;
    if (signal?.aborted) {
      resolve(serverFailure(commandId, "run_ended", "Agent run has ended"));
      return;
    }

    const timer = setTimeout(() => {
      settlePending(commandId, serverFailure(commandId, "timeout", "Browser did not acknowledge client command in time"));
    }, clampedTimeout);
    timer.unref?.();

    let detachAbort: (() => void) | undefined;
    if (signal) {
      const onRunEnded = () => {
        settlePending(
          commandId,
          serverFailure(commandId, "run_ended", "Agent run ended before browser acknowledged command"),
        );
      };
      signal.addEventListener("abort", onRunEnded, { once: true });
      detachAbort = () => signal.removeEventListener("abort", onRunEnded);
    }

    map.set(commandId, { runId, storeScope: run.storeScope, timer, detachAbort, resolve });

    try {
      const origin = originOf(run);
      run.push({
        type: "client_command",
        commandId,
        command: parsed.data,
        ...(origin ? { origin } : {}),
        expiresInMs: browserBudgetMs(clampedTimeout),
        issuedAt: new Date().toISOString(),
      });
    } catch (e) {
      settlePending(
        commandId,
        serverFailure(commandId, "push_failed", e instanceof Error ? e.message : "Failed to push client command"),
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
  const reason = browserReason(payload);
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
