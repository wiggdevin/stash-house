// @vitest-environment node
import { rmSync } from "node:fs";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import {
  CLIENT_ACK_BROWSER_REASONS,
  CLIENT_ACK_SERVER_REASONS,
  clientAckStatusFor,
  ClientCommandOutcomeSchema,
  type ChatEvent,
  type StoreScope,
} from "@stash/schema";
import { ackClientCommand, dispatchClientCommand, type ClientCommandResult } from "@/agent-server/client-bridge";
import { agentGlobals, closeRun, type LiveRun } from "@/agent-server/state";
import { fixtureScope } from "../fixture-store";
import { BASE, tempStore } from "../agent/server/helpers";

const storeDir = tempStore("client-ack-route");
const ackRoute = await import("@/app/api/agent/client-ack/route");

const OWNER: StoreScope = { workspaceId: "ws-acks", userId: "user-acks" };
const OTHER: StoreScope = { workspaceId: "ws-acks", userId: "user-other" };
const created: string[] = [];
let seq = 0;

function liveRunFor(onPush: (e: ChatEvent) => void = () => {}, scope: StoreScope = OWNER): LiveRun {
  const runId = "r_" + (++seq).toString(16).padStart(32, "0");
  const run: LiveRun = {
    runId,
    scope: "library",
    agentName: "chat.acks",
    conversationId: "c_" + "e".repeat(32),
    storeScope: scope,
    allowGeneration: false,
    maxGenerations: 0,
    generations: 0,
    sourceItemIds: new Set(),
    ended: new AbortController(),
    push: onPush,
  };
  agentGlobals().runs.set(runId, run);
  created.push(runId);
  return run;
}

/** Dispatches a command on a fresh run and returns the pending result with the pushed command id. */
function dispatchOnRun(timeoutMs = 2000) {
  const pushed: Array<Extract<ChatEvent, { type: "client_command" }>> = [];
  const run = liveRunFor((e) => {
    if (e.type === "client_command") pushed.push(e);
  });
  const pending = dispatchClientCommand(run.runId, { type: "navigate", href: "/search?q=warm" }, timeoutMs, OWNER);
  const commandId = pushed[0]!.commandId;
  return { run, pending, commandId };
}

afterAll(() => rmSync(storeDir, { recursive: true, force: true }));

afterEach(() => {
  for (const id of created.splice(0)) {
    const run = agentGlobals().runs.get(id);
    if (run) closeRun(run);
    agentGlobals().runs.delete(id);
  }
});

describe("client bridge acknowledgement shape", () => {
  it("keeps a positive ack exactly as before, with no status or reason", async () => {
    const { pending, commandId } = dispatchOnRun();
    expect(ackClientCommand(commandId, { ok: true, result: { navigated: "/search?q=warm" }, revision: 7 }, OWNER)).toBe(true);
    expect(await pending).toEqual({ ok: true, commandId, result: { navigated: "/search?q=warm" }, revision: 7 });
  });

  it("maps a browser reason to a status and keeps its details", async () => {
    const { pending, commandId } = dispatchOnRun();
    const details = { reason: "navigation_mismatch", expected: "/search?q=warm", actual: "/" };
    expect(ackClientCommand(commandId, { ok: false, error: "Navigation was not confirmed", result: details, revision: 3 }, OWNER)).toBe(true);
    expect(await pending).toEqual({
      ok: false,
      commandId,
      error: "Navigation was not confirmed",
      status: "failed",
      reason: "navigation_mismatch",
      result: details,
      revision: 3,
    });
  });

  it("reports a superseded command as stale", async () => {
    const { pending, commandId } = dispatchOnRun();
    ackClientCommand(commandId, { ok: false, error: "replaced", result: { reason: "superseded" } }, OWNER);
    await expect(pending).resolves.toMatchObject({ ok: false, status: "stale", reason: "superseded" });
  });

  it("treats a missing, malformed or server-reserved browser reason as a generic client error", async () => {
    const cases: Array<{ reason?: string; result?: unknown }> = [
      {},
      { result: { reason: "timeout" } },
      { reason: "run_ended" },
      { reason: "forbidden" },
      { result: { reason: 42 } },
      { result: { reason: "Not Snake" } },
      { result: ["superseded"] },
      { result: "superseded" },
    ];
    for (const extra of cases) {
      const { pending, commandId } = dispatchOnRun();
      ackClientCommand(commandId, { ok: false, ...extra }, OWNER);
      const res = await pending;
      expect(res, JSON.stringify(extra)).toMatchObject({ ok: false, status: "failed", reason: "client_error" });
      expect(res.error).toBe("Browser reported the client command failed");
    }
  });

  it("keeps a well-formed reason it does not know yet, as failed", async () => {
    const { pending, commandId } = dispatchOnRun();
    ackClientCommand(commandId, { ok: false, reason: "selection_mismatch" }, OWNER);
    await expect(pending).resolves.toMatchObject({ ok: false, status: "failed", reason: "selection_mismatch" });
  });

  it("prefers the top-level reason over the one in result", async () => {
    const { pending, commandId } = dispatchOnRun();
    ackClientCommand(commandId, { ok: false, reason: "superseded", result: { reason: "navigation_mismatch" } }, OWNER);
    await expect(pending).resolves.toMatchObject({ ok: false, status: "stale", reason: "superseded" });
  });

  it("counts only an explicit ok: true as success", async () => {
    const { pending, commandId } = dispatchOnRun();
    ackClientCommand(commandId, { ok: "yes" as unknown as boolean, result: { navigated: true } }, OWNER);
    await expect(pending).resolves.toMatchObject({ ok: false, status: "failed", reason: "client_error" });
  });

  it("times out with a negative ack, never a success", async () => {
    const { pending } = dispatchOnRun(100);
    const res = await pending;
    expect(res).toMatchObject({
      ok: false,
      status: "timeout",
      reason: "timeout",
      error: "Browser did not acknowledge client command in time",
    });
  });

  it("refuses dispatch with a rejected status and pushes nothing", async () => {
    const pushed: ChatEvent[] = [];
    const run = liveRunFor((e) => pushed.push(e));
    const invalid = await dispatchClientCommand(run.runId, { type: "navigate" } as never, 2000, OWNER);
    expect(invalid).toMatchObject({ ok: false, status: "rejected", reason: "invalid_command" });
    const notLive = await dispatchClientCommand("r_" + "f".repeat(32), { type: "close_modal" }, 2000, OWNER);
    expect(notLive).toMatchObject({ ok: false, status: "rejected", reason: "run_not_live", error: "Agent run is not live" });
    const foreign = await dispatchClientCommand(run.runId, { type: "close_modal" }, 2000, OTHER);
    expect(foreign).toMatchObject({ ok: false, status: "rejected", reason: "forbidden" });
    expect(pushed).toHaveLength(0);
  });

  it("reports a push failure as rejected", async () => {
    const run = liveRunFor(() => {
      throw new Error("stream closed");
    });
    const res = await dispatchClientCommand(run.runId, { type: "close_modal" }, 2000, OWNER);
    expect(res).toMatchObject({ ok: false, status: "rejected", reason: "push_failed", error: "stream closed" });
  });

  it("cancels a waiting command when the run ends, and refuses one on an ended run", async () => {
    const { run, pending } = dispatchOnRun();
    run.ended!.abort();
    await expect(pending).resolves.toMatchObject({ ok: false, status: "cancelled", reason: "run_ended" });

    const pushed: ChatEvent[] = [];
    const ended = liveRunFor((e) => pushed.push(e));
    ended.ended!.abort();
    const res = await dispatchClientCommand(ended.runId, { type: "close_modal" }, 2000, OWNER);
    expect(res).toMatchObject({ ok: false, status: "cancelled", reason: "run_ended" });
    expect(pushed).toHaveLength(0);
  });

  it("maps every shared reason to the documented status", () => {
    const expected: Record<string, ClientCommandResult["status"]> = {
      invalid_command: "rejected",
      run_not_live: "rejected",
      forbidden: "rejected",
      push_failed: "rejected",
      run_ended: "cancelled",
      timeout: "timeout",
      expired: "timeout",
      superseded: "stale",
      displaced: "stale",
      workspace_mismatch: "failed",
    };
    for (const reason of [...CLIENT_ACK_SERVER_REASONS, ...CLIENT_ACK_BROWSER_REASONS]) {
      expect(clientAckStatusFor(reason), reason).toBe(expected[reason] ?? "failed");
    }
    expect([clientAckStatusFor("expired"), clientAckStatusFor("displaced"), clientAckStatusFor("workspace_mismatch")]).toEqual([
      "timeout",
      "stale",
      "failed",
    ]);
  });

  it("produces results that match the shared ClientCommandOutcome contract", async () => {
    const results: ClientCommandResult[] = [];
    const ok = dispatchOnRun();
    ackClientCommand(ok.commandId, { ok: true, result: { navigated: "/" }, revision: 2 }, OWNER);
    results.push(await ok.pending);
    const failed = dispatchOnRun();
    ackClientCommand(failed.commandId, { ok: false, error: "x".repeat(10), reason: "filters_mismatch", result: { expected: "/search" } }, OWNER);
    results.push(await failed.pending);
    results.push(await dispatchOnRun(100).pending);
    results.push(await dispatchClientCommand("r_" + "f".repeat(32), { type: "close_modal" }, 2000, OWNER));
    const ended = dispatchOnRun();
    ended.run.ended!.abort();
    results.push(await ended.pending);
    for (const res of results) expect(ClientCommandOutcomeSchema.safeParse(res).success, JSON.stringify(res)).toBe(true);
  });
});

describe("stale client replies", () => {
  it("ignores an ack that arrives after the timeout", async () => {
    const { pending, commandId } = dispatchOnRun(100);
    const res = await pending;
    expect(res.status).toBe("timeout");
    expect(ackClientCommand(commandId, { ok: true, result: { navigated: "/search?q=warm" } }, OWNER)).toBe(false);
    expect(res).toMatchObject({ ok: false, status: "timeout" });
  });

  it("ignores a second ack for the same command", async () => {
    const { pending, commandId } = dispatchOnRun();
    expect(ackClientCommand(commandId, { ok: false, result: { reason: "navigation_mismatch" } }, OWNER)).toBe(true);
    expect(ackClientCommand(commandId, { ok: true }, OWNER)).toBe(false);
    await expect(pending).resolves.toMatchObject({ ok: false, reason: "navigation_mismatch" });
  });

  it("ignores an ack after the run ended", async () => {
    const { run, pending, commandId } = dispatchOnRun();
    run.ended!.abort();
    await pending;
    expect(ackClientCommand(commandId, { ok: true }, OWNER)).toBe(false);
  });

  it("does not let an old command's ack settle a newer command", async () => {
    const first = dispatchOnRun(100);
    await first.pending;
    const second = dispatchOnRun();
    expect(ackClientCommand(first.commandId, { ok: true }, OWNER)).toBe(false);
    expect(ackClientCommand(second.commandId, { ok: true, result: { navigated: "/search?q=warm" } }, OWNER)).toBe(true);
    await expect(second.pending).resolves.toMatchObject({ ok: true, commandId: second.commandId });
  });

  it("refuses a reply from another actor and still accepts the owner's", async () => {
    const { pending, commandId } = dispatchOnRun();
    expect(ackClientCommand(commandId, { ok: false, result: { reason: "superseded" } }, OTHER)).toBe(false);
    expect(ackClientCommand(commandId, { ok: true }, OWNER)).toBe(true);
    await expect(pending).resolves.toMatchObject({ ok: true });
  });
});

describe("POST /api/agent/client-ack", () => {
  const postAck = (body: unknown) =>
    ackRoute.POST(new Request(`${BASE}/api/agent/client-ack`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

  function dispatchForRoute() {
    const pushed: Array<Extract<ChatEvent, { type: "client_command" }>> = [];
    const run = liveRunFor((e) => {
      if (e.type === "client_command") pushed.push(e);
    }, fixtureScope());
    const pending = dispatchClientCommand(run.runId, { type: "navigate", href: "/b/x" }, 2000);
    return { pending, commandId: pushed[0]!.commandId };
  }

  it("still accepts the old body", async () => {
    const { pending, commandId } = dispatchForRoute();
    const res = await postAck({ commandId, ok: true, result: { navigated: "/b/x" }, revision: 1 });
    expect(res.status).toBe(200);
    await expect(pending).resolves.toEqual({ ok: true, commandId, result: { navigated: "/b/x" }, revision: 1 });
  });

  it("accepts a top-level reason and derives the status itself", async () => {
    const { pending, commandId } = dispatchForRoute();
    const res = await postAck({ commandId, ok: false, status: "failed", reason: "superseded", error: "replaced", result: { expected: "/b/x" } });
    expect(res.status).toBe(200);
    await expect(pending).resolves.toMatchObject({ ok: false, status: "stale", reason: "superseded", result: { expected: "/b/x" } });
  });

  it("refuses a status that contradicts ok, and leaves the command pending", async () => {
    const { pending, commandId } = dispatchForRoute();
    expect((await postAck({ commandId, ok: true, status: "timeout" })).status).toBe(400);
    expect((await postAck({ commandId, ok: false, reason: "Not Snake" })).status).toBe(400);
    expect((await postAck({ commandId, ok: false, reason: "navigation_mismatch" })).status).toBe(200);
    await expect(pending).resolves.toMatchObject({ ok: false, reason: "navigation_mismatch" });
  });

  it("answers 404 to a stale ack", async () => {
    const { pending, commandId } = dispatchForRoute();
    expect((await postAck({ commandId, ok: false, reason: "navigation_mismatch" })).status).toBe(200);
    await pending;
    const stale = await postAck({ commandId, ok: true });
    expect(stale.status).toBe(404);
    expect(await stale.json()).toMatchObject({ acked: false });
  });
});
