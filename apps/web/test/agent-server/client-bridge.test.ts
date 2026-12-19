// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import type { ChatEvent, StoreScope } from "@stash/schema";
import { ackClientCommand, dispatchClientCommand } from "@/agent-server/client-bridge";
import { agentGlobals, closeRun, type LiveRun } from "@/agent-server/state";

const OWNER_SCOPE: StoreScope = { workspaceId: "ws-alpha", userId: "user-1" };
const OTHER_USER: StoreScope = { workspaceId: "ws-alpha", userId: "user-2" };
const OTHER_WORKSPACE: StoreScope = { workspaceId: "ws-beta", userId: "user-1" };

const createdRunIds: string[] = [];

function registerRun(runId: string, storeScope: StoreScope, onPush: (e: ChatEvent) => void): LiveRun {
  const run: LiveRun = {
    runId,
    scope: "library",
    agentName: "chat.bridge",
    conversationId: "c_" + "a".repeat(32),
    storeScope,
    allowGeneration: false,
    maxGenerations: 0,
    generations: 0,
    sourceItemIds: new Set(),
    ended: new AbortController(),
    push: onPush,
  };
  agentGlobals().runs.set(runId, run);
  createdRunIds.push(runId);
  return run;
}

afterEach(() => {
  for (const id of createdRunIds.splice(0)) {
    const run = agentGlobals().runs.get(id);
    if (run) closeRun(run);
    agentGlobals().runs.delete(id);
  }
});

describe("Move 4: client-bridge tenant & actor ownership enforcement", () => {
  it("allows dispatch and ack when workspaceId and userId match", async () => {
    const pushed: ChatEvent[] = [];
    const runId = "r_" + "a".repeat(32);
    registerRun(runId, OWNER_SCOPE, (e) => pushed.push(e));

    const pending = dispatchClientCommand(runId, { type: "close_modal" }, 2000, OWNER_SCOPE);
    expect(pushed).toHaveLength(1);
    const cmdEv = pushed[0] as Extract<ChatEvent, { type: "client_command" }>;
    expect(cmdEv.type).toBe("client_command");

    const acked = ackClientCommand(cmdEv.commandId, { ok: true, result: { closed: true }, revision: 4 }, OWNER_SCOPE);
    expect(acked).toBe(true);

    const res = await pending;
    expect(res).toEqual({
      ok: true,
      commandId: cmdEv.commandId,
      result: { closed: true },
      revision: 4,
    });
  });

  it("refuses dispatch from a different user or workspace without pushing to the run", async () => {
    const pushed: ChatEvent[] = [];
    const runId = "r_" + "b".repeat(32);
    registerRun(runId, OWNER_SCOPE, (e) => pushed.push(e));

    const wrongUser = await dispatchClientCommand(runId, { type: "close_modal" }, 2000, OTHER_USER);
    expect(wrongUser.ok).toBe(false);
    expect(wrongUser.error).toMatch(/different actor|workspace/i);

    const wrongWorkspace = await dispatchClientCommand(runId, { type: "close_modal" }, 2000, OTHER_WORKSPACE);
    expect(wrongWorkspace.ok).toBe(false);
    expect(wrongWorkspace.error).toMatch(/different actor|workspace/i);

    expect(pushed).toHaveLength(0);
  });

  it("rejects ack from a different actor/workspace without cancelling the owner's pending command", async () => {
    const pushed: ChatEvent[] = [];
    const runId = "r_" + "c".repeat(32);
    registerRun(runId, OWNER_SCOPE, (e) => pushed.push(e));

    const pending = dispatchClientCommand(runId, { type: "navigate", href: "/library" }, 2000, OWNER_SCOPE);
    const cmdEv = pushed[0] as Extract<ChatEvent, { type: "client_command" }>;

    // Foreign actors cannot hijack or cancel the command
    expect(ackClientCommand(cmdEv.commandId, { ok: false, error: "hijack" }, OTHER_USER)).toBe(false);
    expect(ackClientCommand(cmdEv.commandId, { ok: false, error: "hijack" }, OTHER_WORKSPACE)).toBe(false);

    // Legitimate owner can still acknowledge it cleanly
    expect(ackClientCommand(cmdEv.commandId, { ok: true, result: { navigated: true } }, OWNER_SCOPE)).toBe(true);
    await expect(pending).resolves.toMatchObject({ ok: true, commandId: cmdEv.commandId, result: { navigated: true } });
  });

  it("remains backward-compatible when scope is omitted", async () => {
    const pushed: ChatEvent[] = [];
    const runId = "r_" + "d".repeat(32);
    registerRun(runId, OWNER_SCOPE, (e) => pushed.push(e));

    const pending = dispatchClientCommand(runId, { type: "close_modal" }, 2000);
    const cmdEv = pushed[0] as Extract<ChatEvent, { type: "client_command" }>;
    expect(ackClientCommand(cmdEv.commandId, { ok: true })).toBe(true);
    await expect(pending).resolves.toMatchObject({ ok: true, commandId: cmdEv.commandId });
  });
});
