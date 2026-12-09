/** WARN 7 (design/1d): the tool line and the working capsule never show a raw id (uuid, `wr_…`). */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { summarize } from "@/agent-server/runner";
import { activityOf, Part } from "@/agent-ui/ChatPanel";
import { toolSummaryText, type Turn, type TurnPart } from "@/agent-ui/thread";
import { setIdOfSummary } from "@/maker/web-refs/client";

// Placements now carry result cards (Open uses the router).
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => "/canvas/main" }));

const UUID = "01a254c5-6b1e-4d0a-9c39-2a1f0f6d7e11";
const SET = "wr_1111222233334444";
const RAW = /[0-9a-f]{8}-[0-9a-f]{4}|wr_[0-9a-f]{16}|\bnode [A-Za-z0-9_-]{6,}/;
type ToolPart = Extract<TurnPart, { kind: "tool" }>;
const tool = (name: ToolPart["name"], summary: string, items?: ToolPart["items"]): ToolPart => ({ kind: "tool", callId: "c1", name, status: "ok", summary, error: null, items });

describe("runner summaries carry no ids except the web reference set (the grid reads it)", () => {
  it.each([
    ["place_item", { itemId: "i1", nodeId: UUID }, "placed on the canvas"],
    ["get_item", { item: { id: UUID }, doc: "x" }, "1 item with doc"],
    ["create_section", { sectionId: UUID }, "section added"],
    ["generate_image", { job: { id: UUID, status: "queued" } }, "job queued"],
  ] as const)("%s", (name, data, want) => {
    const s = summarize(name, JSON.stringify(data));
    expect(s).toBe(want);
    expect(s).not.toMatch(RAW);
  });
});

describe("toolSummaryText", () => {
  it("names the placed item, with a plain fallback", () => {
    expect(toolSummaryText(tool("place_item", "placed on the canvas", [{ itemId: "i1", title: "Web page design", cover: null, nodeIds: [UUID] }]))).toBe("Placed Web page design");
    expect(toolSummaryText(tool("place_item", "placed on the canvas"))).toBe("Placed on the canvas");
  });

  it("rewords lines stored before the runner dropped ids", () => {
    expect(toolSummaryText(tool("place_item", `placed node ${UUID}`))).toBe("Placed on the canvas");
    expect(toolSummaryText(tool("get_item", `item ${UUID} with doc`))).toBe("1 item with doc");
    expect(toolSummaryText(tool("create_section", `section ${UUID}`))).toBe("section added");
    expect(toolSummaryText(tool("get_generation", `job ${UUID} succeeded`))).toBe("job succeeded");
  });

  it("strips the set id from the web reference line but the grid can still read it", () => {
    const raw = summarize("search_web_references", JSON.stringify({ setId: SET, results: [{}, {}] }));
    expect(setIdOfSummary(raw)).toBe(SET);
    expect(toolSummaryText(tool("search_web_references", raw))).toBe("2 web references");
  });
});

describe("rendered text", () => {
  it("the tool line shows the item title, not the node id", () => {
    render(<Part part={tool("place_item", `placed node ${UUID}`, [{ itemId: "i1", title: "Web page design", cover: null, nodeIds: [UUID] }])} live={false} />);
    const line = screen.getByTestId("agent-tool-line");
    expect(line.textContent).toContain("Placed Web page design");
    expect(line.textContent).not.toMatch(RAW);
    expect(line.innerHTML).not.toMatch(RAW);
  });

  it("the working capsule's tool line (activityOf) has no raw id", () => {
    const turns = [{ id: "t", role: "assistant", parts: [tool("search_web_references", `2 web references, set ${SET}`)] }] as unknown as Turn[];
    expect(activityOf(turns).toolLine).toBe("Search web references · 2 web references");
  });
});
