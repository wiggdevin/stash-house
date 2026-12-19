import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_TOOL_INPUTS, AgentChangeV2Schema, CLIENT_ACK_REASONS, ClientAckReasonSchema, clientAckStatusFor, AgentReceiptSchema, ClientCommandAckBodySchema, ClientCommandOutcomeSchema,
  PlaceAssetsInputSchema, PlaceAssetsResultSchema, ResearchProvenanceSchema, ResearchResultItemSchema, ResearchSaveProvenanceSchema,
  ResearchSourceIdsInputSchema, ResearchSourceSelectionSchema, RowDiffSetSchema, UndoOutcomeSchema, countPlacements,
  emptyRowDiffSet, isKnownClientAckReason, membershipRowKey, normalizeResearchSource, parseAgentChange, pickRowKey,
  retryablePlacementIndexes, type PlaceAssetOutcome, type SaveRowSnapshot,
} from "../src/index";

const save = (over: Partial<SaveRowSnapshot> = {}): SaveRowSnapshot => ({
  id: "s_1", boardId: "b_1", itemId: "it_1", part: null, order: "a0", note: null, savedAt: "2026-12-19T00:00:00.000Z", createdBy: "u_1", ...over,
});

describe("AgentChange v2 contract", () => {
  it("keeps legacy receipt rows on the legacy path and parses typed rows", () => {
    const legacy = { action: "add_saves", boardId: "b_1", saveIds: ["s_1"] };
    expect(parseAgentChange(legacy)).toEqual({ version: 1, change: legacy });
    expect(parseAgentChange({ trashId: "tr_1", action: "delete_item" }).version).toBe(1);

    const typed = { v: 2, kind: "store", action: "remove_saves", rows: { saves: [{ before: save(), after: null }] } };
    const parsed = parseAgentChange(typed);
    expect(parsed.version).toBe(2);
    if (parsed.version === 2 && parsed.change.kind === "store") {
      expect(parsed.change.rows.saves[0]!.before).toEqual(save());
      expect(parsed.change.rows.boards).toEqual([]);
    }
    // A typed record and a legacy record both fit the stored receipt shape.
    expect(AgentReceiptSchema.parse({ id: "rc_1", runId: "r_1", scope: "library", summary: "x", createdAt: "t", undoneAt: null, changes: [legacy, typed] }).changes).toHaveLength(2);
  });

  it("refuses corrupt typed rows instead of treating them as legacy", () => {
    const out = parseAgentChange({ v: 2, kind: "store", action: "nope", rows: {} });
    expect(out.version).toBe("invalid");
    expect(parseAgentChange({ v: 2, kind: "store", action: "add_saves", rows: { saves: [{ before: null, after: null }] } }).version).toBe("invalid");
    expect(parseAgentChange({ v: 2, kind: "store", action: "add_saves", rows: { saves: [{ before: save(), after: save({ id: "s_2" }) }] } }).version).toBe("invalid");
  });

  it("carries the canvas inverse as an opaque payload tagged by kind and version", () => {
    const inverse = { kind: "canvas-node-removal", version: 1, removed: ["n1"], cascaded: [], nodes: [{ id: "n1", map: "artboards", data: { x: 1 } }], unparented: [], containers: [] };
    const change = AgentChangeV2Schema.parse({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "c1", nodeIds: ["n1"], inverse });
    expect(change.kind === "canvas" && change.inverse).toEqual(inverse);
    expect(AgentChangeV2Schema.safeParse({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "c1", nodeIds: ["n1"], inverse: { version: 1 } }).success).toBe(false);
  });

  it("keys memberships and picks by their unique slot", () => {
    expect(membershipRowKey({ kitId: "k", itemId: "i", part: null })).toBe(membershipRowKey({ kitId: "k", itemId: "i", part: "" as unknown as null }));
    expect(pickRowKey({ canvasId: "c", itemId: "i", part: "palette" })).not.toBe(pickRowKey({ canvasId: "c", itemId: "i", part: null }));
    expect(RowDiffSetSchema.parse({})).toEqual(emptyRowDiffSet());
  });

  it("reports undo as counts or typed conflicts", () => {
    expect(UndoOutcomeSchema.parse({ ok: true, restored: { boards: 1, items: 0, saves: 3, memberships: 0, picks: 0, nodes: 0 } }).ok).toBe(true);
    expect(UndoOutcomeSchema.safeParse({ ok: false, conflicts: [] }).success).toBe(false);
    expect(UndoOutcomeSchema.parse({ ok: false, conflicts: [{ entity: "save", id: "s_1", code: "changed", message: "moved" }] }).ok).toBe(false);
  });
});

describe("place_assets contract", () => {
  it("accepts operationId and item keys, refuses duplicate explicit keys, and serializes for MCP", () => {
    const input = { operationId: "op_12345678", items: [{ itemId: "a", key: "k1" }, { itemId: "b" }, { itemId: "a" }] };
    expect(PlaceAssetsInputSchema.parse(input).items).toHaveLength(3);
    expect(PlaceAssetsInputSchema.safeParse({ items: [{ itemId: "a", key: "k" }, { itemId: "b", key: "k" }] }).success).toBe(false);
    expect(PlaceAssetsInputSchema.safeParse({ operationId: "short", items: [{ itemId: "a" }] }).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.place_assets).toBe(PlaceAssetsInputSchema);
    expect(z.toJSONSchema(PlaceAssetsInputSchema).type).toBe("object");
  });

  it("types each outcome and offers a retry for the retryable failures", () => {
    const outcomes: PlaceAssetOutcome[] = [
      { index: 0, itemId: "a", part: null, status: "placed", nodeId: "n1", x: 0, y: 0 },
      { index: 1, itemId: "b", part: null, status: "already_placed", nodeId: "n2" },
      { index: 2, itemId: "c", part: null, status: "failed", code: "slot_conflict", error: "busy", retryable: true },
      { index: 3, itemId: "d", part: "palette", status: "failed", code: "part_not_found", error: "no part", retryable: false },
    ];
    const counts = countPlacements(outcomes);
    expect(counts).toEqual({ requested: 4, placed: 1, alreadyPlaced: 1, failed: 2 });
    expect(retryablePlacementIndexes(outcomes)).toEqual([2]);
    const result = PlaceAssetsResultSchema.parse({
      canvasId: "c1", layout: "grid", operationId: "op_12345678", outcomes, counts, nodeIds: ["n1", "n2"],
      placed: [{ nodeId: "n1", itemId: "a", part: null, x: 0, y: 0 }],
      retry: { canvasId: "c1", operationId: "op_12345678", items: [{ itemId: "c", key: "c-0" }] },
    });
    expect(result.retry?.items).toHaveLength(1);
    expect(PlaceAssetsResultSchema.safeParse({ ...result, outcomes: [{ index: 0, itemId: "a", part: null, status: "failed", code: "boom", error: "x", retryable: true }] }).success).toBe(false);
  });
});

describe("research source contract", () => {
  it("normalizes aliases, de-duplicates and refuses unknown sources", () => {
    expect(normalizeResearchSource(" Twentyfirst ")).toBe("21st");
    expect(normalizeResearchSource("catalog")).toBe("inspo");
    expect(normalizeResearchSource("bing")).toBeNull();
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(normalizeResearchSource(name)).toBeNull();
      expect(ResearchSourceSelectionSchema.safeParse([name]).success).toBe(false);
    }
    expect(ResearchSourceSelectionSchema.parse(["web", "search", "awwwards", "21st.dev"])).toEqual(["web", "awwwards", "21st"]);
    expect(ResearchSourceSelectionSchema.safeParse(["web", "bing"]).success).toBe(false);
    expect(ResearchSourceSelectionSchema.parse([])).toEqual([]);
  });

  it("keeps tool inputs plain: canonical ids, 1 to 5, unique", () => {
    expect(ResearchSourceIdsInputSchema.safeParse(["url", "web", "inspo", "awwwards", "21st"]).success).toBe(true);
    expect(ResearchSourceIdsInputSchema.safeParse(["web", "web"]).success).toBe(false);
    expect(ResearchSourceIdsInputSchema.safeParse(["search"]).success).toBe(false);
    expect(AGENT_TOOL_INPUTS.research_web.safeParse({ query: "brutalist type", sources: ["awwwards"] }).success).toBe(true);
    expect(AGENT_TOOL_INPUTS.save_web_asset.safeParse({
      url: "https://example.com/a.png", resultId: "rr_0123456789abcdef",
      provenance: { source: "web", query: null, pageUrl: "https://example.com/", retrievedAt: "2026-12-19T20:00:00.000Z" },
    }).success).toBe(true);
    expect(AGENT_TOOL_INPUTS.save_web_asset.safeParse({ url: "https://example.com/a.png", resultId: "rr_bad" }).success).toBe(false);
    for (const name of ["research_web", "save_web_asset"] as const) expect(z.toJSONSchema(AGENT_TOOL_INPUTS[name]).type).toBe("object");
  });

  it("types results with id, savable flag and provenance", () => {
    const provenance = { source: "awwwards", query: "brutalist type", pageUrl: null, retrievedAt: "2026-12-19T20:00:00.000Z", alsoFoundIn: ["web"] };
    expect(ResearchProvenanceSchema.parse(provenance)).toEqual(provenance);
    expect(ResearchResultItemSchema.safeParse({ id: "rr_0123456789abcdef", title: "t", url: "https://example.com/", source: "awwwards", savable: true, provenance }).success).toBe(true);
    expect(ResearchSaveProvenanceSchema.safeParse({ source: "web" }).success).toBe(true);
    // A result's provenance passes back unchanged into a save.
    expect(ResearchSaveProvenanceSchema.parse(provenance)).toEqual(provenance);
    expect(ResearchSaveProvenanceSchema.safeParse({ source: "nope" }).success).toBe(false);
  });
});

describe("client ack contract", () => {
  it("keeps old ack bodies valid and makes status agree with ok", () => {
    expect(ClientCommandAckBodySchema.safeParse({ commandId: "cmd_1", ok: true }).success).toBe(true);
    expect(ClientCommandAckBodySchema.safeParse({ commandId: "cmd_1", ok: false, status: "stale", reason: "revision_mismatch" }).success).toBe(true);
    expect(ClientCommandAckBodySchema.safeParse({ commandId: "cmd_1", ok: true, status: "timeout" }).success).toBe(false);
    expect(ClientCommandAckBodySchema.safeParse({ commandId: "cmd_1", ok: false, reason: "Not Snake" }).success).toBe(false);
    expect(isKnownClientAckReason("filters_mismatch")).toBe(true);
    expect(isKnownClientAckReason("filter_mismatch")).toBe(false);
    expect(ClientCommandOutcomeSchema.parse({ ok: false, commandId: "c", status: "timeout", reason: "timeout", error: "no ack", result: { expected: 1, actual: 2 } }).ok).toBe(false);
    // The success shape the bridge returns today stays valid.
    expect(ClientCommandOutcomeSchema.safeParse({ ok: true, commandId: "c", result: { href: "/" }, revision: 3 }).success).toBe(true);
    expect(ClientCommandOutcomeSchema.safeParse({ ok: true, commandId: "c", error: "browser note" }).success).toBe(true);
  });

  it("derives the failure status from the reason", () => {
    expect(["invalid_command", "run_not_live", "forbidden", "push_failed"].map(clientAckStatusFor)).toEqual(["rejected", "rejected", "rejected", "rejected"]);
    expect([clientAckStatusFor("run_ended"), clientAckStatusFor("timeout"), clientAckStatusFor("superseded"), clientAckStatusFor("filters_mismatch"), clientAckStatusFor("new_reason")])
      .toEqual(["cancelled", "timeout", "stale", "failed", "failed"]);
    for (const r of CLIENT_ACK_REASONS) expect(ClientAckReasonSchema.safeParse(r).success).toBe(true);
  });
});
