import { randomBytes } from "node:crypto";
import { ClientCommandSchema, type ClientCommand, type StoreScope } from "@stash/schema";
import { liveRun } from "./state";

export interface ClientCommandResult {
  ok: boolean;
  commandId: string;
  result?: unknown;
  error?: string;
  revision?: number;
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

function pendingMap(): Map<string, PendingCommand> {
  const g = globalThis as typeof globalThis & { [KEY]?: Map<string, PendingCommand> };
  return (g[KEY] ??= new Map<string, PendingCommand>());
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
    return Promise.resolve({ ok: false, commandId, error: "Invalid client command payload" });
  }
  const run = liveRun(runId);
  if (!run) {
    return Promise.resolve({ ok: false, commandId, error: "Agent run is not live" });
  }
  if (scope && !sameActor(run.storeScope, scope)) {
    return Promise.resolve({ ok: false, commandId, error: "Agent run belongs to a different actor or workspace" });
  }

  const clampedTimeout = Number.isFinite(timeoutMs)
    ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(timeoutMs)))
    : DEFAULT_TIMEOUT_MS;

  return new Promise<ClientCommandResult>((resolve) => {
    const map = pendingMap();

    const timer = setTimeout(() => {
      settlePending(commandId, {
        ok: false,
        commandId,
        error: "Browser did not acknowledge client command in time",
      });
    }, clampedTimeout);
    timer.unref?.();

    const signal = run.ended?.signal;
    const onRunEnded = () => {
      settlePending(commandId, {
        ok: false,
        commandId,
        error: "Agent run ended before browser acknowledged command",
      });
    };
    let detachAbort: (() => void) | undefined;
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        resolve({ ok: false, commandId, error: "Agent run has ended" });
        return;
      }
      signal.addEventListener("abort", onRunEnded, { once: true });
      detachAbort = () => signal.removeEventListener("abort", onRunEnded);
    }

    map.set(commandId, { runId, storeScope: run.storeScope, timer, detachAbort, resolve });

    try {
      run.push({ type: "client_command", commandId, command: parsed.data });
    } catch (e) {
      settlePending(commandId, {
        ok: false,
        commandId,
        error: e instanceof Error ? e.message : "Failed to push client command",
      });
    }
  });
}

export function ackClientCommand(
  commandId: string,
  payload: ClientCommandAckPayload,
  scope?: StoreScope,
): boolean {
  if (!commandId || typeof commandId !== "string") return false;
  const entry = pendingMap().get(commandId);
  if (!entry) return false;
  if (scope && !sameActor(entry.storeScope, scope)) return false;
  return settlePending(commandId, {
    ok: Boolean(payload.ok),
    commandId,
    ...(payload.result !== undefined ? { result: payload.result } : {}),
    ...(payload.error !== undefined ? { error: payload.error } : {}),
    ...(payload.revision !== undefined ? { revision: payload.revision } : {}),
  });
}
