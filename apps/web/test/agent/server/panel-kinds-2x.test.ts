// @vitest-environment node
/**
 * Slice 2x: an agent turn can answer with an ItemGrid (2G request c) or an ad contact sheet (2B request 4). The
 * message alone selects the kind; the sheet publishes under the ad library, everything else under chat.
 */
import { rmSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import type { ChatEvent, ChatRequest } from "@stash/schema";
import { ConversationResponseSchema } from "@stash/schema";
import { BASE, FAKE, ndjson, post, tempStore } from "./helpers";

const dir = tempStore("panel-kinds-2x");
// 1E: a chat to a canvas is refused unless the canvas is registered (open mode too).
(await import("../../fixture-store")).fixtureScope("c2x");
const chat = await import("@/app/api/agent/chat/route");
const conv = await import("@/app/api/agent/conversations/[id]/route");
const { panelKind, panelRules, panelSummary, PanelStream, panelTools } = await import("@/agent-server/genui");
const { allowedTools } = await import("@/agent-server/runner");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const req = (message: string): ChatRequest => ({ scope: { type: "library" }, message, context: { surface: "library", selectedNodeIds: [], itemIds: [] } });
const lib = { scope: { type: "library" }, context: { surface: "library", selectedNodeIds: [], itemIds: [] } };
const onCanvas = { scope: { type: "canvas", canvasId: "c2x" }, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] } };
const send = (bin: string, message: string, at: object = lib) => {
  process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(post("/api/agent/chat", { ...at, message }));
};

describe("panelKind", () => {
  it.each([
    ["show my chairs as a grid", "ItemGrid"],
    ["Please find red lamps as grid", "ItemGrid"],
    ["compare ad layouts for this frame", "AdContactSheet"],
    ["Make an ad contact sheet", "AdContactSheet"],
    ["suggest a palette for dusk", "Palette"],
    ["make a spring campaign", "CampaignBriefForm"],
    ["show my chairs", null],
    ["explain ad layouts", null],
  ])("%s → %s", (message, kind) => expect(panelKind(req(message))).toBe(kind));

  it("tells the model the exact call for each new kind", () => {
    expect(panelRules(req("show my chairs as a grid")).join("\n")).toContain('root = ItemGrid(["itemId", ...])');
    const ad = panelRules(req("compare ad layouts"));
    expect(ad[0]).toContain("for the ad v1 library");
    expect(ad[1]).toContain('root = AdContactSheet("Short headline"');
  });
});

describe("campaign (slice 2x request 10)", () => {
  const canvasReq = (message: string) => ({ ...onCanvas, message }) as ChatRequest;

  it("on a canvas 'make a campaign' is the campaign library; elsewhere the chat form; a sent brief is a normal turn", () => {
    expect(panelKind(canvasReq("make a spring campaign"))).toBe("CampaignBrief");
    expect(panelKind(req("make a spring campaign"))).toBe("CampaignBriefForm");
    expect(panelKind(canvasReq("Campaign brief:\nObjective: x\nAudience: y"))).toBeNull();
  });

  it("the campaign turn may compose ads; other panels read only except report_friction in the local log", () => {
    expect([...allowedTools(canvasReq("make a campaign"))].sort()).toEqual(["compose_ad", "get_canvas", "get_item", "report_friction", "search_library"]);
    expect([...allowedTools(req("make a campaign"))].sort()).toEqual(["get_item", "report_friction", "search_library"]);
    expect(panelTools("Palette")).not.toContain("compose_ad");
  });

  it("report_friction in a read-only panel accepts only a local report and keeps it out of replay", async () => {
    const events = await ndjson(await send("telemetry", "show my chairs as a grid")).rest();
    const start = events[0];
    if (start?.type !== "start") throw Error("missing start");
    expect(events.at(-1)).toMatchObject({type:"done",toolCalls:0,toolErrors:0});
    expect(events.some(e => e.type === "panel")).toBe(true);
    const {telemetry} = await import("@/agent-server/telemetry");
    const {PERSONAL_WORKSPACE_ID} = await import("@stash/data");
    const records = telemetry(PERSONAL_WORKSPACE_ID).list({limit:10}).filter(r => r.runId === start.runId);
    expect(records.map(r => r.kind)).toEqual(["blocked","tool","run"]);
    expect(records[1]?.tool).toBe("report_friction");
    const res = await conv.GET(new Request(BASE+"/api/agent/conversations/"+start.conversationId+"?scope=library"),
      {params:Promise.resolve({id:start.conversationId})});
    expect(res.status).toBe(200);
    expect(await res.text()).not.toMatch(/Show the approval step|report_friction|compose_ad/);
  }, 15000);

  it("tells the model to compose once per format, then name those frames", () => {
    const rules = panelRules(canvasReq("make a campaign")).join("\n");
    expect(rules).toContain("campaign v1 library");
    expect(rules).toContain("compose_ad once per format");
    expect(rules).toContain('root = CampaignBrief("Campaign name", ["frameId", ...], "Headline", "Subline", "CTA")');
    expect(rules).not.toContain("tool calls,");
    expect(panelRules(req("make a campaign")).join("\n")).toContain('root = CampaignBriefForm("Short campaign title")');
  });

  it("publishes only the final brief, under the campaign library, and drops text from before a tool call", () => {
    const got: [Extract<ChatEvent, { type: "panel" }>, boolean][] = [];
    const s = new PanelStream("CampaignBrief", (e, final) => got.push([e, final]), () => {
      throw new Error("failed");
    });
    s.delta("I will make the ads.");
    s.toolCall();
    s.composed("f1");
    s.composed("f2");
    const src = 'root = CampaignBrief("Spring", ["f1", "f2"], "Hi", "", "")';
    s.delta(src);
    s.finish("");
    expect(got).toEqual([[{ type: "panel", libraryId: "campaign", version: 1, source: src }, true]]);
  });

  it("refuses a brief that names a frame its run did not make (review 2z W7)", () => {
    const got: unknown[] = [];
    const failed: string[] = [];
    const s = new PanelStream("CampaignBrief", (e) => got.push(e), (_code, message) => void failed.push(message));
    s.toolCall();
    s.composed("f1");
    s.finish('root = CampaignBrief("Spring", ["f1", "someone-elses-ad"], "Hi", "", "")');
    expect(got).toEqual([]);
    expect(failed).toEqual(["The campaign named an ad this run did not make."]);
  });

  it("summarises a brief by its name and ad count, never its frame ids", () => {
    const line = panelSummary({ libraryId: "campaign", version: 1, source: 'root = CampaignBrief("Spring", ["f1", "f2"], "Hi", "", "")' });
    expect(line).toBe('Panel CampaignBrief "Spring": 2 ads');
  });
});

describe("PanelStream library by kind", () => {
  it("an ad sheet publishes under the ad library, a grid under chat", () => {
    const got: Extract<ChatEvent, { type: "panel" }>[] = [];
    const fail = () => {
      throw new Error("failed");
    };
    new PanelStream("AdContactSheet", (e, final) => final && got.push(e), fail).finish('root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])');
    new PanelStream("ItemGrid", (e, final) => final && got.push(e), fail).finish('root = ItemGrid(["a"])');
    expect(got.map((e) => [e.libraryId, e.version])).toEqual([["ad", 1], ["chat", 1]]);
  });

  it("summarises the checked parts of a sheet and a grid", () => {
    expect(panelSummary({ libraryId: "ad", version: 1, source: 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])' })).toBe('Panel AdContactSheet "Quiet light": overlay, split, poster');
    expect(panelSummary({ libraryId: "chat", version: 1, source: 'root = ItemGrid(["a", "b"])' })).toBe("Panel ItemGrid items: a, b");
  });
});

/** The stream repeats the panel as it grows; the stored turn keeps exactly one. */
async function onePanel(bin: string, message: string, at?: object) {
  const events = await ndjson(await send(bin, message, at)).rest();
  expect(events.at(-1)?.type).toBe("done");
  const streamed = new Set(events.filter((e) => e.type === "panel").map((e) => JSON.stringify(e)));
  expect(streamed.size).toBe(1);
  const id = (events[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
  const got = ConversationResponseSchema.parse(await (await conv.GET(new Request(`${BASE}/api/agent/conversations/${id}?scope=${at ? "canvas%3Ac2x" : "library"}`), { params: Promise.resolve({ id }) })).json());
  const stored = got.messages.flatMap((m) => m.events ?? []).filter((e) => e.type === "panel");
  expect(stored).toHaveLength(1);
  expect(JSON.stringify(stored[0])).toBe([...streamed][0]);
  return stored[0];
}

describe("runner", () => {
  it("a mocked ItemGrid reply publishes one panel", async () => {
    expect(await onePanel("grid", "show my chairs as a grid")).toEqual({ type: "panel", libraryId: "chat", version: 1, source: 'root = ItemGrid(["a"])' });
  });

  it("a mocked campaign turn composes two ads, then stores one campaign panel", async () => {
    expect(await onePanel("campaign", "make a spring campaign", onCanvas)).toEqual({
      type: "panel",
      libraryId: "campaign",
      version: 1,
      source: 'root = CampaignBrief("Spring drop", ["frame_0", "frame_1"], "Spring drop", "New season", "Shop now")',
    });
  });

  it("a mocked ad sheet reply publishes one ad panel", async () => {
    expect(await onePanel("adsheet", "compare ad layouts")).toEqual({ type: "panel", libraryId: "ad", version: 1, source: 'root = AdContactSheet("Quiet light", ["overlay", "split", "poster"])' });
  });
});
