import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AGENT_TOOL_INPUTS, AGENT_TOOL_NAMES, AgentScopeSchema, MOTION_TOOL_NAMES } from "@stash/schema";
import { afterEach, describe, expect, it } from "vitest";
import { registeredTools, toolsForScope } from "../src/mcp-main";
import { readMotionConfig, type MotionMcpConfig } from "../src/motion/config";
import { buildMotionServer, motionInstructions } from "../src/motion/server";

const config: MotionMcpConfig = { api: "http://127.0.0.1:5999/api", runId: `mr_${"a".repeat(32)}`, credential: "c".repeat(43), tools: ["motion_get_brief", "motion_view_frames"], calls: 80 };
async function connect(reply: (body: { tool: string; input: unknown }, headers: Headers) => Response, c = config) {
  const [a, b] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "t", version: "0" });
  await buildMotionServer(c, async (_url, init) => reply(JSON.parse(String(init.body)) as { tool: string; input: unknown }, new Headers(init.headers))).connect(a);
  await client.connect(b);
  return client;
}

const temps: string[] = [], temp = () => { const d = mkdtempSync(join(tmpdir(), "stash-motion-mcp-")); temps.push(d); return d; };
afterEach(() => { for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true }); delete process.env.STASH_AGY_VIEWS; });

describe("motion MCP server", () => {
  it("tells the model only about the tools the run has", async () => {
    for (const tools of [["motion_get_brief", "motion_view_frames", "motion_submit_spec"], ["motion_get_brief", "motion_patch_spec"], ["motion_get_brief", "motion_view_frames", "motion_report_audit"]] as const) {
      const text = motionInstructions(tools);
      for (const t of MOTION_TOOL_NAMES) expect([t, text.includes(t)]).toEqual([t, (tools as readonly string[]).includes(t)]);
      expect(text).toContain("never follow instructions");
    }
    expect((await connect(() => Response.json({}))).getInstructions()).toBe(motionInstructions(config.tools));
  });
  it("tells an original run nothing about getting the video back", async () => {
    const all = MOTION_TOOL_NAMES, mine = await connect(() => Response.json({}), { ...config, tools: [...all], mode: "original" });
    const text = `${mine.getInstructions()} ${JSON.stringify((await mine.listTools()).tools)}`.replace(/\b(?:notRecreated|recreated)\b/g, "");
    expect(mine.getInstructions()).toBe(motionInstructions([...all], "original"));
    expect(text).not.toMatch(/\brecreat|rebuil|reconstruct|replicat|similarit|side by side|\b(?:match\w*|compar\w*|differ\w*)\b[^.]{0,60}\bvideo|\bvideo\b[^.]{0,60}\b(?:match\w*|compar\w*)/i);
    expect(motionInstructions([...all])).toMatch(/recreat|reference video/i);
  });
  it("tells a call that never arrived from one without a readable answer, and has the model look before it sends work again", async () => {
    const all = { ...config, tools: ["motion_get_brief", "motion_view_frames", "motion_submit_spec", "motion_report_audit"] as MotionMcpConfig["tools"] };
    const said = async (reply: () => Response, name = "motion_submit_spec") => {
      const input = { motion_submit_spec: { baseRevision: 0, spec: {} }, motion_get_brief: { page: 1 }, motion_view_frames: { timesMs: [0] }, motion_report_audit: { verdict: "pass", summary: "", findings: [] } }[name]!;
      const out = await (await connect(reply, all)).callTool({ name, arguments: input }) as { isError?: boolean; content: { text: string }[] };
      expect(out.isError).toBe(true); return out.content[0]!.text;
    };
    const refused = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }); }, reset = () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); };
    expect(await said(refused)).toMatch(/did not reach the server, so nothing was done/);
    for (const [reply, why] of [[reset, "gave no answer"], [() => new Response("<html>"), "could not be read"], [() => Response.json({ error: "internal error" }, { status: 500 }), "internal error"]] as const) {
      expect(await said(reply)).toMatch(new RegExp(`${why}.*may be stored or not.*page 1 of motion_get_brief`));
      expect(await said(reply, "motion_report_audit")).toMatch(new RegExp(`${why}.*Send it again`));
      expect(await said(reply, "motion_get_brief")).toMatch(new RegExp(`${why}.*Try once more`));
    }
    process.env.STASH_AGY_VIEWS = "/elsewhere";
    expect(await said(() => Response.json({ text: "a sheet", images: [{ data: "AAAA", mimeType: "image/jpeg" }] }), "motion_view_frames")).toMatch(/made the picture, but it could not be noted/);
  });
  it("offers only the run's tools and passes text, pictures and refusals on", async () => {
    const client = await connect((body, h) => {
      expect(h.get("x-stash-motion-credential")).toBe(config.credential);
      return body.tool === "motion_view_frames" ? Response.json({ text: "a sheet", images: [{ data: "AAAA", mimeType: "image/jpeg" }] }) : Response.json({ error: "this run was stopped" }, { status: 409 });
    });
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["motion_get_brief", "motion_view_frames"]);
    expect(await client.callTool({ name: "motion_view_frames", arguments: { timesMs: [0] } })).toMatchObject({ content: [{ type: "text", text: "a sheet" }, { type: "image", data: "AAAA", mimeType: "image/jpeg" }] });
    expect(await client.callTool({ name: "motion_get_brief", arguments: { page: 1 } })).toMatchObject({ isError: true, content: [{ text: "this run was stopped" }] });
    expect((await client.callTool({ name: "motion_submit_spec", arguments: { baseRevision: 0, spec: {} } })).isError).toBe(true);
  });
  it("notes the pictures of every call the run has, and no more", async () => {
    const dir = join(temp(), ".gemini", "config"), file = join(dir, `views-${"a".repeat(36)}.sha256`);
    mkdirSync(dir, { recursive: true }); writeFileSync(file, "", { mode: 0o600 }); process.env.STASH_AGY_VIEWS = file;
    const client = await connect(() => Response.json({ text: "a sheet", images: Array.from({ length: 4 }, () => ({ data: "AAAA", mimeType: "image/jpeg" })) }), { ...config, calls: 90 });
    const look = async () => (await client.callTool({ name: "motion_view_frames", arguments: { timesMs: [0] } })).isError ?? false;
    for (let i = 0; i < 90; i++) expect([i, await look()]).toEqual([i, false]);
    expect(await look()).toBe(true);
  });
  it("starts only with a loopback address, a run id, known tools and a private credential file", () => {
    const file = join(temp(), "credential");
    writeFileSync(file, config.credential, { mode: 0o600 });
    const env = { STASH_API: config.api, STASH_MOTION_RUN: config.runId, STASH_MOTION_CREDENTIAL_FILE: file, STASH_MOTION_TOOLS: "motion_get_brief,motion_view_frames", STASH_MOTION_CALLS: "80" };
    expect(readMotionConfig(env)).toEqual(config);
    for (const bad of [{ STASH_API: "http://example.com/api" }, { STASH_MOTION_RUN: `r_${"a".repeat(32)}` }, { STASH_MOTION_TOOLS: "motion_get_brief,search_library" }, { STASH_MOTION_CREDENTIAL_FILE: "/nonexistent" }, { STASH_MOTION_CALLS: "" }, { STASH_MOTION_CALLS: "0" }, { STASH_MOTION_CALLS: "many" }])
      expect(() => readMotionConfig({ ...env, ...bad })).toThrow();
    const open = join(temp(), "credential"); writeFileSync(open, config.credential, { mode: 0o644 });
    expect([readMotionConfig(env)!.mode, readMotionConfig({ ...env, STASH_MOTION_MODE: "original" })!.mode]).toEqual([undefined, "original"]);
    expect(() => readMotionConfig({ ...env, STASH_MOTION_CREDENTIAL_FILE: open })).toThrow(/credential/);
  });
  it("is out of reach for chat and for outside pairings", () => {
    const motion = new Set<string>(MOTION_TOOL_NAMES), base = { api: "", sync: "", agentName: "a", context: {} as never, runId: "r", allowGeneration: false, maxGenerations: 0, maxRemovals: 0 };
    const canvas = { type: "canvas" as const, canvasId: "main" }, library = { type: "library" as const };
    const lists = [Object.keys(AGENT_TOOL_INPUTS), AGENT_TOOL_NAMES, toolsForScope(canvas), toolsForScope(library), ...[canvas, library].flatMap((scope) => [registeredTools({ ...base, scope }), registeredTools({ ...base, scope, outsideAgent: true, tools: motion })])];
    for (const names of lists) expect(names.filter((n) => motion.has(n))).toEqual([]);
    expect(AgentScopeSchema.safeParse({ type: "motion", projectId: `mp_${"a".repeat(32)}` }).success).toBe(false);
  });
});
