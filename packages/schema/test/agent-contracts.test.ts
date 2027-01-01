import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  AGENT_TOOL_INPUTS, AgentChangeV2Schema, CLIENT_ACK_REASONS, CanvasRemovalClocksSchema, ChatEventSchema, RESEARCH_TOOL_RESULTS_MAX, RESEARCH_TOOL_WARNING_CHARS,
  ChatMessageSchema, ResearchToolPayloadSchema, readStoredEvents, sanitizeResearchPayload, ClientAckReasonSchema, clientAckStatusFor, AgentReceiptSchema, ClientCommandAckBodySchema, ClientCommandOutcomeSchema,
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

  it("carries the canvases a change's picks were already deleted from, with their deletion stamps", () => {
    const change = { v: 2, kind: "store", action: "delete_item", rows: emptyRowDiffSet(), deletedCanvases: [{ canvasId: "cv1", deletedAt: "2026-12-19T12:00:00.000Z" }] };
    expect(parseAgentChange(change)).toEqual({ version: 2, change });
    expect(parseAgentChange({ ...change, deletedCanvases: [] }).version).toBe(2);
    expect(parseAgentChange({ ...change, deletedCanvases: [{ canvasId: "cv1", deletedAt: "t", restores: 0 }, { canvasId: "cv2", deletedAt: "t", restores: 3 }] }).version).toBe(2);
    for (const deletedCanvases of [[{ canvasId: "cv1", deletedAt: "t", restores: -1 }], [{ canvasId: "cv1", deletedAt: "t", restores: 1.5 }], [{ canvasId: "cv1", deletedAt: "t", restores: "1" }], [{ canvasId: "", deletedAt: "t" }], [{ canvasId: "cv1", deletedAt: "" }], [{ canvasId: "cv1" }], [{ canvasId: "cv1", deletedAt: "t", extra: 1 }], "cv1", [null]]) {
      expect(parseAgentChange({ ...change, deletedCanvases }).version).toBe("invalid");
    }
  });

  it("carries the boards item rows listed while those boards were already gone, whatever their ids look like", () => {
    const change = { v: 2, kind: "store", action: "delete_item", rows: emptyRowDiffSet(), missingBoards: [`b_${"0".repeat(32)}`, "b_custom_123"] };
    expect(parseAgentChange(change)).toEqual({ version: 2, change });
    for (const missingBoards of [[""], "b_1", [1], [null]]) expect(parseAgentChange({ ...change, missingBoards }).version).toBe("invalid");
  });

  it("carries the board instances the saves undo would put back sit on", () => {
    const change = { v: 2, kind: "store", action: "move_saves", rows: emptyRowDiffSet(), saveBoards: [{ id: "b_1", identity: "0".repeat(32) }] };
    expect(parseAgentChange(change)).toEqual({ version: 2, change });
    expect(parseAgentChange({ ...change, saveBoards: [] }).version).toBe(2);
    for (const saveBoards of [[{ id: "b_1", identity: "0".repeat(31) }], [{ id: "b_1", identity: "G".repeat(32) }], [{ id: "", identity: "0".repeat(32) }], [{ id: "b_1" }], [{ id: "b_1", identity: "0".repeat(32), extra: 1 }], "b_1", [null]]) {
      expect(parseAgentChange({ ...change, saveBoards }).version).toBe("invalid");
    }
  });

  it("carries the arrival records of the kit members and picks undo would put back, null for none", () => {
    const arrivals = [
      { entity: "membership", kitId: "u_kit", itemId: "u_a", part: null, afterSeq: 0 },
      { entity: "pick", canvasId: "cv1", itemId: "u_a", part: "palette", afterSeq: 4 },
      { entity: "pick", canvasId: "cv1", itemId: "u_b", part: null, afterSeq: null },
    ];
    const change = { v: 2, kind: "store", action: "update_picks", rows: emptyRowDiffSet(), arrivals };
    expect(parseAgentChange(change)).toEqual({ version: 2, change });
    for (const bad of [
      { entity: "save", id: "s_1", afterSeq: 0 }, { entity: "pick", canvasId: "cv1", itemId: "u_a", part: null, afterSeq: -1 },
      { entity: "pick", canvasId: "cv1", itemId: "u_a", part: null, afterSeq: 1.5 }, { entity: "pick", canvasId: "cv1", itemId: "u_a", part: null },
      { entity: "pick", kitId: "u_kit", itemId: "u_a", part: null, afterSeq: 0 }, { entity: "membership", kitId: "u_kit", itemId: "", part: null, afterSeq: 0 },
      { entity: "pick", canvasId: "cv1", itemId: "u_a", part: null, afterSeq: 0, extra: 1 },
    ]) expect(parseAgentChange({ ...change, arrivals: [bad] }).version).toBe("invalid");
  });

  it("refuses typed envelopes of any other version, or with none, before they could reach a legacy undo path", () => {
    // Read as legacy, this record would have its board deleted by the legacy create_board undo.
    const v3 = { v: 3, kind: "store", action: "create_board", boardId: "b_1" };
    expect(parseAgentChange(v3)).toEqual({ version: "invalid", change: v3, error: "unsupported change version 3" });
    for (const v of [1, 0, null, "2", 2.5, { n: 2 }, [2]]) expect(parseAgentChange({ v, action: "create_board", boardId: "b_1" }).version).toBe("invalid");
    expect(parseAgentChange({ v: 3, kind: "canvas", action: "remove_nodes", canvasId: "c_1" }).version).toBe("invalid");
    for (const kind of ["store", "canvas"]) {
      expect(parseAgentChange({ kind, action: "create_board", boardId: "b_1" })).toEqual({
        version: "invalid", change: { kind, action: "create_board", boardId: "b_1" }, error: "a typed change must name its version",
      });
    }
    // Every legacy shape routes record (no `v`, no typed kind) stays on the legacy path, as stored.
    for (const legacy of [
      { action: "create_board", boardId: "b_1" }, { action: "update_board", boardId: "b_1", before: { title: "x" } }, { action: "reorder_boards", before: [] },
      { action: "delete_board", trashId: "tr_1", boardId: "b_1" }, { action: "create_item", itemId: "u_1" }, { action: "update_item", itemId: "u_1", before: { id: "u_1", kind: "link" } },
      { action: "delete_item", trashId: "tr_1", itemId: "u_1" }, { action: "update_picks", canvasId: "c_1", before: [] }, { action: "rename_canvas", canvasId: "c_1", previousTitle: "x" },
      { action: "create_component", artifactId: "a_1" }, { action: "update_component", artifactId: "a_1", before: {} }, { action: "update_chrome", scope: "s", before: null },
      { trashId: "tr_1" }, { action: "add_saves", boardId: "b_1", saveIds: ["s_1"], v: undefined },
    ] as Record<string, unknown>[]) expect(parseAgentChange(legacy)).toEqual({ version: 1, change: legacy });
  });

  it("carries the canvas inverse as an opaque payload tagged by kind and version", () => {
    const inverse = { kind: "canvas-node-removal", version: 1, removed: ["n1"], cascaded: [], nodes: [{ id: "n1", map: "artboards", data: { x: 1 } }], unparented: [], containers: [] };
    const change = AgentChangeV2Schema.parse({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "c1", nodeIds: ["n1"], inverse });
    expect(change.kind === "canvas" && change.inverse).toEqual(inverse);
    expect(AgentChangeV2Schema.safeParse({ v: 2, kind: "canvas", action: "remove_nodes", canvasId: "c1", nodeIds: ["n1"], inverse: { version: 1 } }).success).toBe(false);
  });

  it("reads canvas removals with and without the clocks of their own write, and refuses bad clocks", () => {
    const inverse = { kind: "canvas-node-removal", version: 1, removed: ["n1"], cascaded: [], nodes: [{ id: "n1", map: "artboards", data: { x: 1 } }], unparented: [], containers: [] };
    const clockless = { v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_1", nodeIds: ["n1"], inverse };
    expect(parseAgentChange(clockless)).toEqual({ version: 2, change: clockless });
    const clocked = { ...clockless, clocks: { "1789345621": 4, "0": 1 } };
    expect(parseAgentChange(clocked)).toEqual({ version: 2, change: clocked });
    expect(CanvasRemovalClocksSchema.parse(clocked.clocks)).toEqual(clocked.clocks);
    const sixteen = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [String(i + 1), 1]));
    expect(parseAgentChange({ ...clockless, clocks: sixteen }).version).toBe(2);
    for (const clocks of [{ "17": 0 }, { "01": 1 }, { "-1": 1 }, { abc: 1 }, {}, { ...sixteen, "17": 1 }, { "12345678901": 1 }, { "5": 1.5 }, []]) {
      expect(parseAgentChange({ ...clockless, clocks }).version).toBe("invalid");
      expect(CanvasRemovalClocksSchema.safeParse(clocks).success).toBe(false);
    }
    // A media hold taken on the uploads the inverse names rides on the change too.
    const held = { ...clocked, mediaHoldId: `mh_${"a".repeat(32)}` };
    expect(parseAgentChange(held)).toEqual({ version: 2, change: held });
    expect(parseAgentChange({ ...clockless, mediaHoldId: "mh_x" }).version).toBe("invalid");
  });

  it("reads the canvas removal record the undo route stores, clocked and clockless, exactly as stored", () => {
    // What the agent undo route (apps/web api/agent/undo) stores for an agent's removal of one image node: the change
    // with @stash/doc's inverse and the clocks of the agent's own canvas write, after a JSON round trip.
    const id = "01a29091-cc98-7be6-a365-bcee1531a391";
    const node = {
      id, name: "fx-undo-c", orderIndex: "a2", parentId: null, left: 1000, top: 0, width: 256, height: 320, scaleX: 1, scaleY: 1, angle: 0,
      visible: true, locked: false, type: "item", itemId: "fx-undo-c", itemKind: "image", part: null, display: "card",
      cache: { title: "fx-undo-c", cover: null, width: 256, height: 320 }, subdocGuid: null, embedded: null, detachedFrom: null, parts: [],
    };
    const stored = {
      v: 2, kind: "canvas", action: "remove_nodes", canvasId: "cv_undo_canvas", nodeIds: [id],
      inverse: {
        kind: "canvas-node-removal", version: 1, removed: [id], cascaded: [], nodes: [{ id, map: "artboards", data: node }],
        unparented: [], containers: [], groups: [], sum: "10f402d776a911",
      },
      clocks: { "3573515997": 2 },
    };
    for (const record of [stored, (({ clocks: _c, ...rest }) => rest)(stored)]) {
      expect(parseAgentChange(record)).toEqual({ version: 2, change: record });
      expect(AgentChangeV2Schema.parse(record)).toEqual(record);
    }
  });

  it("refuses an item row whose JSON is not that item", () => {
    const at = "2026-12-19T00:00:00.000Z", id = `u_${"1".repeat(32)}`;
    const row = (json: string) => ({ v: 2, kind: "store", action: "delete_item", rows: { items: [{ before: { id, kind: "link", json, createdBy: "u_1", createdAt: at, updatedAt: at }, after: null }] } });
    expect(parseAgentChange(row(JSON.stringify({ id, kind: "link", title: "x" }))).version).toBe(2);
    for (const json of ["{bad", "[1]", "null", JSON.stringify({ id: `u_${"2".repeat(32)}`, kind: "link" }), JSON.stringify({ id, kind: "image" }), JSON.stringify({ kind: "link" })]) {
      expect(parseAgentChange(row(json)).version).toBe("invalid");
    }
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

  it("says what to do about a link to a file on the person's own computer", () => {
    const why = (url: string) => AGENT_TOOL_INPUTS.save_web_asset.safeParse({ url, resultId: "rr_0123456789abcdef" }).error?.issues.map((i) => i.message).join(" ") ?? "";
    expect(why("file:///Users/syn/cards.html")).toMatch(/own computer.*drop its pictures or videos, or a screenshot of it, onto the canvas/);
    expect(why("not a link")).toBe("Invalid URL");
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

describe("research payload on tool_result events", () => {
  const row = (n: number, over: Record<string, unknown> = {}) => ({
    id: `rr_${n.toString(16).padStart(16, "0")}`, title: `Result ${n}`, url: `https://example.com/${n}`, source: "web", savable: true,
    provenance: { source: "web", query: "grids", pageUrl: null, retrievedAt: "2026-12-19T20:00:00.000Z" }, ...over,
  });
  const result = (over: Record<string, unknown> = {}) => ({ type: "tool_result", callId: "c1", name: "research_web", ok: true, summary: "20 results", error: null, ...over });

  it("parses research on events tolerantly and keeps the writer form strict", () => {
    const research = { results: Array.from({ length: 20 }, (_, i) => row(i)), warnings: ["21st.dev timed out"] };
    expect(ChatEventSchema.parse(result({ research }))).toMatchObject({ research: { results: expect.any(Array) } });
    expect(ResearchToolPayloadSchema.parse(research)).toEqual(research);
    // A malformed payload is "no research", never an invalid event: live runs and reloads keep working.
    const tooMany = { results: Array.from({ length: RESEARCH_TOOL_RESULTS_MAX + 1 }, (_, i) => row(i)), warnings: [] };
    for (const bad of ["nope", { results: "x" }, { results: [], warnings: [7] }, { results: [{ bad: true }] }]) {
      const parsed = ChatEventSchema.parse(result({ research: bad }));
      expect(parsed.type === "tool_result" && parsed.research).toBeUndefined();
    }
    // Live parsing salvages exactly what replay salvages: first 50 valid rows, string warnings only.
    const salvage = { ...tooMany, warnings: [7, " slow source "] };
    const live = ChatEventSchema.parse(result({ research: salvage }));
    const replayed = readStoredEvents([result({ research: salvage })])[0]!;
    expect(live).toEqual(replayed);
    expect(live.type === "tool_result" && [live.research?.results.length, live.research?.warnings]).toEqual([RESEARCH_TOOL_RESULTS_MAX, ["slow source"]]);
    expect(ResearchToolPayloadSchema.safeParse(tooMany).success).toBe(false);
    expect(ResearchToolPayloadSchema.safeParse({ results: [{ ...row(1), url: "local://x" }], warnings: [] }).success).toBe(false);
    // Older summary-only events, live or in a stored message, still parse.
    expect(ChatEventSchema.parse(result())).not.toHaveProperty("research");
    expect(ChatMessageSchema.parse({ id: "m", conversationId: "c", role: "assistant", text: "", events: [result(), result({ research: tooMany })], context: null, createdAt: "t" }).events).toHaveLength(2);
  });

  it("keeps research on a live event only for a successful research_web result, as replay does", () => {
    const research = { results: [row(1)], warnings: [] };
    const cases = [result({ research }), result({ ok: false, error: "timed out", research }), result({ name: "search_library", research })];
    const live = cases.map((e) => ChatEventSchema.parse(e) as Record<string, unknown>);
    expect(live.map((e) => "research" in e)).toEqual([true, false, false]);
    expect(live).toEqual(readStoredEvents(cases));
  });

  it("replays older summary-only events and drops what cannot ride, without failing the conversation", () => {
    const stored = [
      result(),
      result({ callId: "c2", research: { results: [row(1), { ...row(2), url: "local://component/9" }, row(1), row(3, { source: "21st.dev" })], warnings: ["x".repeat(400), 7] } }),
      result({ callId: "c3", name: "search_library", research: { results: [row(4)], warnings: [] } }),
      result({ callId: "c4", ok: false, research: { results: [row(5)], warnings: [] } }),
      result({ callId: "c5", research: "not an object" }),
      result({ callId: "c6", research: { results: Array.from({ length: 60 }, (_, i) => row(i)), warnings: [] } }),
    ];
    const events = readStoredEvents(stored) as Array<Record<string, any>>;
    expect(events).toHaveLength(6);
    expect(events[0]).not.toHaveProperty("research");
    expect(events[1]!.research.results.map((r: { id: string }) => r.id)).toEqual([row(1).id]);
    expect(events[1]!.research.warnings).toEqual(["x".repeat(RESEARCH_TOOL_WARNING_CHARS)]);
    for (const i of [2, 3, 4]) expect(events[i]).not.toHaveProperty("research");
    expect(events[5]!.research.results).toHaveLength(RESEARCH_TOOL_RESULTS_MAX);
  });

  it("sanitizes untrusted research output for live events", () => {
    expect(sanitizeResearchPayload(null)).toBeNull();
    expect(sanitizeResearchPayload({ results: [] })).toBeNull();
    expect(sanitizeResearchPayload({ results: [], warnings: ["only a warning"] })).toEqual({ results: [], warnings: ["only a warning"] });
    expect(ResearchToolPayloadSchema.parse(sanitizeResearchPayload({ results: [row(1), { bad: true }], warnings: [] }))).toEqual({ results: [row(1)], warnings: [] });
  });
});
