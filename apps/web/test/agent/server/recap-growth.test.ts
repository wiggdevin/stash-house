// @vitest-environment node
/**
 * Spec 1C cut 2: the recap a fresh session gets (another provider, or no session to resume) holds the last 10 turns
 * of up to 900 characters, and each turn lists the names of the tools that wrote in it. Reads, cost checks and failed
 * calls are not listed; a turn with writes but no text is kept.
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { AGENT_ACTIVE_TOOL_NAMES, type ChatEvent, type ChatMessage } from "@stash/schema";
import { tempStore } from "./helpers";

const dir = tempStore("recap-growth");
const { recapOf } = await import("@/agent-server/runner");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const result = (name: string, ok = true): ChatEvent => ({ type: "tool_result", callId: name, name, ok, summary: "", error: ok ? null : "no" }) as unknown as ChatEvent;
const msg = (i: number, text: string, events: ChatEvent[] = []): ChatMessage =>
  ({ id: `m${i}`, conversationId: "c", role: i % 2 ? "assistant" : "user", text, events, createdAt: "", context: null }) as unknown as ChatMessage;

describe("recap growth (Spec 1C cut 2)", () => {
  it("keeps the last 10 turns, each clipped to 900 characters", () => {
    const turns = Array.from({ length: 14 }, (_, i) => msg(i, `turn ${i} ` + "x".repeat(1200)));
    const recap = recapOf(turns);
    expect(recap).toHaveLength(10);
    expect(recap[0]!.text.startsWith("turn 4 ")).toBe(true);
    expect(recap.every((t) => t.text.length === 900 && t.text.endsWith("…"))).toBe(true);
  });

  it("clips the whole turn with its panel lines to 900 characters, the ellipsis included (review item 7)", () => {
    const panel = (n: number) => ({ type: "panel", libraryId: "other", version: 1, source: `root = Grid${n}(1)` }) as unknown as ChatEvent;
    const [long, short] = recapOf([msg(1, "y".repeat(895), [panel(1), panel(2)]), msg(3, "Here.", [panel(3)])]);
    expect(long!.text).toHaveLength(900);
    expect(long!.text.endsWith("…")).toBe(true);
    expect(long!.text.startsWith("y".repeat(895) + "\nPan")).toBe(true);
    expect(short!.text).toBe("Here.\nPanel Grid3");
  });

  it("lists each writing tool once per turn; reads, estimates and failed calls are left out", () => {
    const recap = recapOf([
      msg(0, "pull bottles onto the canvas"),
      msg(1, "Placed six.", [result("search_library"), result("place_item"), result("place_item"), result("estimate_generation"), result("build_site", false), result("move_nodes")]),
      msg(3, "", [result("place_item")]),
      msg(5, "Looked.", [result("view_items"), result("get_canvas")]),
    ]);
    expect(recap).toEqual([
      { role: "user", text: "pull bottles onto the canvas" },
      { role: "assistant", text: "Placed six.", wrote: ["place_item", "move_nodes"] },
      { role: "assistant", text: "", wrote: ["place_item"] },
      { role: "assistant", text: "Looked." },
    ]);
  });

  it("item 2: every tool is classified; only these count as reads (read_site, get_facets, get_generation and estimate_generation too)", () => {
    const reads = ["search_library", "get_item", "list_boards", "get_board", "get_selection", "get_canvas", "get_card", "get_reference",
      "view_items", "view_frame", "get_canvas_history", "get_app_guide", "report_friction", "read_site", "get_facets", "get_generation", "estimate_generation"];
    const [turn] = recapOf([msg(1, "All.", AGENT_ACTIVE_TOOL_NAMES.map((n) => result(n)))]);
    expect(turn!.wrote).toEqual(AGENT_ACTIVE_TOOL_NAMES.filter((n) => !reads.includes(n)));
    expect(turn!.wrote).toContain("search_web_references");
    expect(turn!.wrote).toContain("export_frame");
  });
});
