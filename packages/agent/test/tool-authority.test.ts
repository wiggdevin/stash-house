import { AGENT_TOOL_INPUTS, type AgentToolName } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { TOOL_DESCRIPTIONS, type ToolContext } from "../src/tools";
import { AUTONOMOUS_WORDING, toolDescription } from "../src/tool-authority";
import { makeTestCtx, withMcpClient } from "./helpers";

const NAMES = Object.keys(AGENT_TOOL_INPUTS) as AgentToolName[];
const listed = (ctx: ToolContext) => withMcpClient(ctx, async (c) => Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t.description ?? ""])));
/** Any way a description says a tool reaches only the agent's own or selected things. */
const LIMIT = /you (?:made|placed)|this agent created|made by people|\bown or selected\b|\byours? or selected\b|layersEditable/i;

describe("tool descriptions follow the run's authority", () => {
  it("every replaced phrase is in its description, once", () => {
    for (const [name, pairs] of Object.entries(AUTONOMOUS_WORDING))
      for (const [off] of pairs) expect(TOOL_DESCRIPTIONS[name as AgentToolName].split(off), `${name}: ${off}`).toHaveLength(2);
  });

  it("Autonomous mode on: no tool claims an ownership limit; off: the ones that have it say so", async () => {
    const on = await listed(makeTestCtx({ ownerAutonomy: true }).ctx), off = await listed(makeTestCtx({ ownerAutonomy: false }).ctx);
    expect(Object.keys(on)).toEqual(Object.keys(off));
    expect(off.remove_nodes).toBe("Remove nodes this agent created. Nodes made by people are refused.");
    expect(on.remove_nodes).toBe("Remove any unlocked nodes, whoever made them. Locked nodes are refused: unlock them first.");
    for (const name of Object.keys(off) as AgentToolName[]) expect(off[name], name).toBe(TOOL_DESCRIPTIONS[name]);
    const { ctx } = makeTestCtx({ ownerAutonomy: true });
    for (const name of NAMES) {
      const text = toolDescription(ctx, name);
      expect(text, name).not.toMatch(LIMIT);
      expect(text.length, name).toBeLessThanOrEqual(4000);
      expect(text !== TOOL_DESCRIPTIONS[name], name).toBe(name in AUTONOMOUS_WORDING);
      if (on[name] !== undefined) expect(on[name], name).toBe(text);
    }
  });

  it("an outside agent keeps the limits, whatever the setting", () => {
    const { ctx } = makeTestCtx({ ownerAutonomy: true });
    const outside = { ...ctx, config: { ...ctx.config, outsideAgent: true } } as ToolContext;
    for (const name of NAMES) expect(toolDescription(outside, name), name).toBe(TOOL_DESCRIPTIONS[name]);
  });
});
