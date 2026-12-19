import { describe, expect, it } from "vitest";
import {
  CLIENT_ACK_BROWSER_REASONS, ChatEventSchema, ChatMessageSchema, ClientCommandAckBodySchema, ClientCommandOriginSchema, ClientCommandOutcomeSchema,
  clientAckStatusFor, isKnownClientAckReason, readStoredEvents,
} from "../src/index";

const older = { type: "client_command", commandId: "c1", command: { type: "navigate", href: "/b/test?favorite=1" } } as const;
const newer = {
  ...older, origin: { workspaceId: "personal", canvasId: "cv_1" }, expiresInMs: 15_000, issuedAt: "2026-12-19T21:00:00.000Z",
} as const;

describe("client command origin and deadline", () => {
  it("still parses client_command events stored before origin and deadline existed, live and on replay", () => {
    expect(ChatEventSchema.parse(older)).toEqual(older);
    expect(readStoredEvents([older])).toEqual([older]);
    expect(ChatMessageSchema.parse({ id: "m1", conversationId: "cv", role: "assistant", text: "", events: [older], context: null, createdAt: "2026-12-19T21:00:00.000Z" }).events).toEqual([older]);
  });

  it("carries the issuing workspace and canvas, the issue time and the deadline", () => {
    expect(ChatEventSchema.parse(newer)).toEqual(newer);
    expect(readStoredEvents([newer, older])).toEqual([newer, older]);
    const library = { ...newer, origin: { workspaceId: "w_team-2", canvasId: null } };
    expect(ChatEventSchema.parse(library)).toEqual(library);
    expect(ClientCommandOriginSchema.parse({ workspaceId: "personal", canvasId: null })).toEqual({ workspaceId: "personal", canvasId: null });
  });

  it("refuses a malformed origin, deadline or issue time, and unknown fields on the event", () => {
    for (const bad of [
      { ...newer, origin: { workspaceId: "../other", canvasId: null } },
      { ...newer, origin: { workspaceId: "x".repeat(129), canvasId: null } },
      { ...newer, origin: { workspaceId: "personal", canvasId: "" } },
      { ...newer, origin: { workspaceId: "personal" } },
      { ...newer, origin: { workspaceId: "personal", canvasId: null, extra: 1 } },
      { ...newer, expiresInMs: 0 },
      { ...newer, expiresInMs: 120_001 },
      { ...newer, expiresInMs: 1.5 },
      { ...newer, issuedAt: "yesterday" },
      { ...newer, deadlineAt: 5 },
    ]) expect(ChatEventSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    expect(ChatEventSchema.safeParse({ ...newer, expiresInMs: 1 }).success).toBe(true);
    expect(ChatEventSchema.safeParse({ ...newer, expiresInMs: 120_000 }).success).toBe(true);
  });
});

describe("expired, displaced and workspace_mismatch acks", () => {
  it("are known browser reasons with the statuses they imply", () => {
    for (const r of ["expired", "displaced", "workspace_mismatch"]) expect([CLIENT_ACK_BROWSER_REASONS.includes(r as never), isKnownClientAckReason(r)]).toEqual([true, true]);
    expect(["expired", "displaced", "workspace_mismatch", "timeout", "superseded", "run_ended", "forbidden", "something_new"].map(clientAckStatusFor))
      .toEqual(["timeout", "stale", "failed", "timeout", "stale", "cancelled", "rejected", "failed"]);
  });

  it("flow through the ack body and the outcome", () => {
    expect(ClientCommandAckBodySchema.parse({ commandId: "c1", ok: false, status: "timeout", reason: "expired", error: "the command expired" })).toMatchObject({ reason: "expired" });
    expect(ClientCommandAckBodySchema.safeParse({ commandId: "c1", ok: true, status: "stale", reason: "displaced" }).success).toBe(false);
    expect(ClientCommandOutcomeSchema.parse({ ok: false, commandId: "c1", status: "failed", reason: "workspace_mismatch", error: "this tab shows another workspace" }))
      .toMatchObject({ status: "failed", reason: "workspace_mismatch" });
  });
});
