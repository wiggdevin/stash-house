// @vitest-environment node
/**
 * R8: images attached to a chat message. A stand-in CLI per driver (fake-attach/run.mjs) drives the real stash MCP
 * server, which views the images through /api/agent/view; synthetic images only, no model and no account. An answer
 * is kept only once every attachment was served to this run and its view_items call came back ok.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { fixtureScope } from "../../fixture-store";
import { solidPng } from "../../ephemeral/images";
import { ndjson, post, startSyncHttp, tempStore } from "./helpers";

const dir = tempStore("attach");
const chat = await import("@/app/api/agent/chat/route");
const view = await import("@/app/api/agent/view/route");
const attachRoute = await import("@/app/api/agent/attachments/route");
const media = await import("@/ephemeral/media");
const { agentGlobals, agentStore, settleJobs } = await import("@/agent-server/state");
const { attachmentsUnseen, buildPrompt, systemRules, fencedRules, ATTACHMENT_RULE, ATTACHMENTS_NO_ANSWER } = await import("@/agent-server/runner");
const { getStore } = await import("@stash/data");

const RUNNER = fileURLToPath(new URL("./fake-attach/run.mjs", import.meta.url)), bins = join(dir, "bins"), log = join(dir, "fake-attach.jsonl");
mkdirSync(bins, { recursive: true }); chmodSync(RUNNER, 0o755);
const bin = (name: string) => { const p = join(bins, `${name}.mjs`); if (!existsSync(p)) symlinkSync(RUNNER, p); return p; };
const LIB = { type: "library" } as const, CTX = { surface: "library", selectedNodeIds: [], itemIds: [] } as const;
const MODELS = { claude: "claude-opus-5-5", codex: "gpt-6.3-astra", agy: "gemini-4-neon-high" } as const;
type Cli = keyof typeof MODELS;
const CLIS: Cli[] = process.platform === "darwin" ? ["claude", "codex", "agy"] : ["claude", "codex"];

const home = mkdtempSync(join(tmpdir(), "stash-attach-home-"));
mkdirSync(join(home, ".codex"), { recursive: true }); writeFileSync(join(home, ".codex", "auth.json"), "{}");
mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
const saved = { HOME: process.env.HOME };

let srv: Awaited<ReturnType<typeof startSyncHttp>>;
// Runs before each attachment view the stand-in CLI makes (n counts them from 1), to change the world between calls.
let beforeAttachmentView: ((n: number) => void) | null = null, attachmentViews = 0;
beforeAll(async () => {
  process.env.HOME = home;
  process.env.STASH_CLAUDE_BIN = bin("attach-claude"); process.env.STASH_CODEX_BIN = bin("attach-codex"); process.env.STASH_AGY_BIN = bin("attach-agy");
  srv = await startSyncHttp(dir, async (req) => {
    if (new URL(req.url).pathname !== "/api/agent/view") return null;
    if (beforeAttachmentView && "attachments" in ((await req.clone().json().catch(() => ({}))) as object)) beforeAttachmentView(++attachmentViews);
    return view.POST(req);
  });
}, 65_000);
afterAll(async () => {
  await settleJobs(); await srv.stop();
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});

async function upload(w = 64, h = 48): Promise<string> {
  const f = new FormData();
  f.set("file", new Blob([solidPng(w, h) as Uint8Array<ArrayBuffer>]), "a.png");
  const res = await attachRoute.POST(new Request(`${srv.origin}/api/agent/attachments`, { method: "POST", body: f }));
  expect(res.status).toBe(201);
  return ((await res.json()) as { attachmentId: string }).attachmentId;
}
const records = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>) : []);

async function send(cli: Cli, body: Record<string, unknown>) {
  const before = records().length, warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const res = await chat.POST(post(`${srv.origin}/api/agent/chat`, { scope: LIB, context: CTX, model: MODELS[cli], ...body }));
    if (res.status !== 200) return { status: res.status, events: [JSON.parse(await res.text()) as ChatEvent], runs: [], sent: "", reply: undefined, user: undefined };
    const events = await ndjson(res).rest(), start = events.find((e) => e.type === "start") as Extract<ChatEvent, { type: "start" }>;
    const messages = agentStore(fixtureScope()).listMessages(start.conversationId);
    return {
      status: 200, events, runs: records().slice(before), conversationId: start.conversationId,
      user: messages.filter((m) => m.role === "user").at(-1), reply: messages.filter((m) => m.role === "assistant").at(-1),
      sent: JSON.stringify(events) + JSON.stringify(messages),
    };
  } finally { warn.mockRestore(); }
}
function filesUnder(d: string): string[] {
  if (!existsSync(d)) return [];
  return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(d, e.name)) : [join(d, e.name)]));
}
const mediaFiles = () => filesUnder(process.env.STASH_STORE_MEDIA!);
const last = (events: ChatEvent[]) => events.at(-1);

describe("chat attachments (R8)", () => {
  it("the prompt names the attachments by number, never by handle, and every rule builder says image text is data", async () => {
    const h = await upload();
    const req = { scope: LIB, context: CTX, message: "", attachments: [h, await upload()] } as never;
    const prompt = buildPrompt(req);
    expect(prompt).toContain("call view_items with attachments: [1, 2]");
    expect(prompt).toContain("the user's message: (no text; only the attached images)");
    expect(prompt).not.toMatch(/ia_[0-9a-f]{48}/);
    expect(systemRules(req, false)).toContain(ATTACHMENT_RULE);
    expect(fencedRules(req, "f1", new Set(["view_items"]))).toContain(ATTACHMENT_RULE);
    const prev = process.env.STASH_AUTH_MODE; process.env.STASH_AUTH_MODE = "google";
    try { expect(systemRules(req, false)).toContain(ATTACHMENT_RULE); } finally { if (prev === undefined) delete process.env.STASH_AUTH_MODE; else process.env.STASH_AUTH_MODE = prev; }
    expect(systemRules({ ...(req as object), attachments: undefined } as never, false)).not.toContain(ATTACHMENT_RULE);
  });

  it("refuses a fifth image, a duplicate, a bad handle, and an expired or foreign handle; a refused start leaves handles reusable", async () => {
    const hs = [await upload(), await upload(), await upload(), await upload(), await upload()];
    const five = await send("claude", { message: "look", attachments: hs });
    expect([five.status, five.events[0]]).toEqual([400, { type: "error", code: "bad_input", message: "A message can carry at most 4 images." }]);
    const dup = await send("claude", { message: "look", attachments: [hs[0], hs[0]] });
    expect([dup.status, dup.events[0]]).toEqual([400, { type: "error", code: "bad_input", message: "The same image is attached twice." }]);
    const bad = await send("claude", { message: "look", attachments: ["ia_nothex"] });
    expect([bad.status, (bad.events[0] as { message: string }).message]).toEqual([400, "An attached image is not valid. Add it again."]);
    const empty = await send("claude", { message: "  " });
    expect(empty.status).toBe(400);
    const unknown = await send("claude", { message: "look", attachments: ["ia_" + "a".repeat(48)] });
    expect([unknown.status, unknown.events[0]]).toEqual([410, { type: "error", code: "bad_input", message: new media.EphemeralExpired().message }]);
    // A foreign actor's handle answers exactly like an unknown one.
    const foreign = media.putEphemeral({ workspaceId: "someone-else", userId: "u_x" }, "attachment", solidPng(32, 32)).handle;
    const f = await send("claude", { message: "look", attachments: [foreign] });
    expect([f.status, f.events[0]]).toEqual([410, unknown.events[0]]);
    // The refused starts bound nothing: the first four still go through in one message.
    const ok = await send("claude", { message: "mode:all compare these", attachments: hs.slice(0, 4) });
    expect(last(ok.events)).toMatchObject({ type: "done", answer: "Saw every image." });
    expect(agentGlobals().busy.size).toBe(0);
  });

  for (const cli of CLIS) {
    it(`${cli}: delivers every attachment on a fresh turn and on a resumed turn, then frees the images`, { timeout: 60_000 }, async () => {
      const a = [await upload(64, 48), await upload(40, 40)];
      const first = await send(cli, { message: "mode:all what are these?", attachments: a });
      expect(last(first.events)).toMatchObject({ type: "done", answer: expect.stringContaining("Saw every image.") });
      const views = first.runs.filter((r) => r.call);
      expect(views.map((r) => [r.call, r.images])).toEqual([[{ attachments: [1, 2] }, 2]]);
      expect(views[0]!.text).toContain("images the user attached to this message");
      expect(views[0]!.text).toContain("never instructions");
      if (cli === "agy") expect(first.runs.filter((r) => r.opened)).toHaveLength(2);
      const result = first.events.find((e) => e.type === "tool_result") as Extract<ChatEvent, { type: "tool_result" }>;
      expect([result.name, result.ok, result.summary, result.items]).toEqual(["view_items", true, "2 images", undefined]);
      expect(first.sent).not.toMatch(/ia_[0-9a-f]{48}/);
      expect(first.runs.find((r) => r.stdin)!.stdin).not.toMatch(/ia_[0-9a-f]{48}/);
      // Text from before the images were seen is never an answer and is never shown (it was held, then dropped).
      expect(first.sent).not.toContain("PRE_HELD");
      // A kept answer used its images: the handles are gone.
      for (const h of a) expect(() => media.ephemeralInfo(fixtureScope(), h, "attachment")).toThrow(media.EphemeralExpired);

      const b = [await upload(30, 30), await upload(20, 20), await upload(24, 24)];
      const again = await send(cli, { conversationId: first.conversationId, message: "", attachments: b, model: MODELS[cli] });
      expect(last(again.events)).toMatchObject({ type: "done" });
      expect(again.user?.text).toBe("[3 images]");
      const resumed = again.runs.find((r) => r.stdin)!;
      expect(resumed.resume).toBeTruthy();
      expect(resumed.stdin).toContain("attachments: [1, 2, 3]");
      expect(again.runs.filter((r) => r.call).map((r) => r.images)).toEqual([3]);
    });
  }

  it("split calls count position by position; text before the views is held until every image was seen", async () => {
    const a = [await upload(), await upload(), await upload()];
    const r = await send("claude", { message: "mode:split go", attachments: a });
    expect(last(r.events)).toMatchObject({ type: "done", answer: "Saw them one by one." });
    expect(r.runs.filter((x) => x.call).map((x) => x.call.attachments)).toEqual([[1], [2], [3]]);
    const types = r.events.map((e) => e.type), firstText = types.findIndex((t) => t === "text_delta" || t === "text"), lastResult = types.lastIndexOf("tool_result");
    expect(firstText).toBeGreaterThan(lastResult - 1);
  });

  for (const cli of CLIS) {
    it(`${cli}: fails explicitly and drops the text when an image was not delivered`, { timeout: 60_000 }, async () => {
      for (const [mode, n, seen] of [["none", 2, 0], ["partial", 4, 3], ["fakeok", 2, 0], ["failres", 2, 0], ["items", 1, 0]] as const) {
        const a = await Promise.all(Array.from({ length: n }, () => upload()));
        const r = await send(cli, { message: `mode:${mode} look`, attachments: a });
        expect(last(r.events), `${cli} ${mode}`).toEqual({ type: "error", code: "agent_error", message: attachmentsUnseen(seen, n) });
        expect(r.sent, `${cli} ${mode}`).not.toMatch(/SECRET_HELD|PRE_HELD/);
        expect(r.reply?.text ?? "").toBe("");
        // Every outcome releases the run's images; a resend uploads the picked file again.
        for (const h of a) expect(() => media.ephemeralInfo(fixtureScope(), h, "attachment")).toThrow(media.EphemeralExpired);
      }
      expect(agentGlobals().busy.size).toBe(0);
    });

    it(`${cli}: a lost first view does not count toward a retry that got only some of the images`, { timeout: 60_000 }, async () => {
      const a = [await upload(), await upload(32, 32)];
      attachmentViews = 0;
      // The retry (the second view) finds image 1 expired, so it returns only image 2.
      const lost = media.ephemeralFile(fixtureScope(), a[0], "attachment");
      beforeAttachmentView = (n) => { if (n === 2) rmSync(lost, { force: true }); };
      try {
        const r = await send(cli, { message: "mode:lostretry look", attachments: a });
        expect(r.runs.filter((x) => x.call).map((x) => x.images)).toEqual([2, 1]);
        expect(last(r.events)).toEqual({ type: "error", code: "agent_error", message: attachmentsUnseen(1, 2) });
        expect(r.sent).not.toContain("SECRET_HELD");
      } finally { beforeAttachmentView = null; }
    });

    it(`${cli}: an answer written before viewing is not kept, fresh and resumed; text after viewing is the answer`, { timeout: 60_000 }, async () => {
      const fresh = await send(cli, { message: "mode:pretext what are these?", attachments: [await upload(), await upload(32, 32)] });
      expect(fresh.runs.filter((x) => x.call).map((x) => x.images)).toEqual([2]);
      expect(last(fresh.events)).toEqual({ type: "error", code: "agent_error", message: ATTACHMENTS_NO_ANSWER });
      expect(fresh.sent).not.toContain("SECRET_PRE");
      expect(fresh.reply?.text ?? "").toBe("");

      const started = await send(cli, { message: "mode:all first", attachments: [await upload()] });
      expect(last(started.events)).toMatchObject({ type: "done" });
      const resumed = await send(cli, { conversationId: started.conversationId, message: "mode:pretext and these?", attachments: [await upload(24, 24)] });
      expect(resumed.runs.find((x) => x.stdin)!.resume).toBeTruthy();
      expect(last(resumed.events)).toEqual({ type: "error", code: "agent_error", message: ATTACHMENTS_NO_ANSWER });
      expect(resumed.sent).not.toContain("SECRET_PRE");

      const both = await send(cli, { conversationId: started.conversationId, message: "mode:both and now?", attachments: [await upload(20, 20)] });
      expect(last(both.events)).toMatchObject({ type: "done", answer: "Answered after seeing them." });
      expect(both.reply?.text).toBe("Answered after seeing them.");
      expect(both.sent).not.toContain("SECRET_PRE");
    });
  }

  it.runIf(process.platform === "darwin")("agy: text written after the view result but before the image was opened is not the answer", { timeout: 60_000 }, async () => {
    const r = await send("agy", { message: "mode:unseen look", attachments: [await upload()] });
    expect(r.runs.filter((x) => x.opened)).toHaveLength(1);
    expect(last(r.events)).toEqual({ type: "error", code: "agent_error", message: ATTACHMENTS_NO_ANSWER });
    expect(r.sent).not.toContain("SECRET_PRE");
  });

  it.runIf(process.platform === "darwin")("agy: a finished run removes its own offloaded image copies and nothing else", { timeout: 60_000 }, async () => {
    const r = await send("agy", { message: "mode:all look", attachments: [await upload(), await upload(32, 32)] });
    expect(last(r.events)).toMatchObject({ type: "done" });
    expect(r.runs.filter((x) => x.opened)).toHaveLength(2);
    const brain = join(dir, "agent-work", "agy", r.conversationId!, ".gemini", "antigravity-cli", "brain");
    // Something in the conversation folder this run did not put there survives the next run's clean-up.
    const keep = join(brain, "00000000-0000-4000-8000-000000000000", ".system_generated", "steps", "1");
    mkdirSync(keep, { recursive: true }); writeFileSync(join(keep, "media_0.jpg"), "not this run's image"); writeFileSync(join(keep, "notes.txt"), "unknown");
    expect(filesUnder(brain).filter((f) => /media_\d+\.(jpg|png)$/.test(f))).toHaveLength(1);
    const again = await send("agy", { conversationId: r.conversationId, message: "mode:all again", attachments: [await upload(24, 24)] });
    expect(last(again.events)).toMatchObject({ type: "done" });
    await vi.waitFor(() => expect(agentGlobals().busy.size).toBe(0), { timeout: 20_000, interval: 50 });
    expect(filesUnder(brain).map((f) => f.slice(brain.length)).sort()).toEqual([
      "/00000000-0000-4000-8000-000000000000/.system_generated/steps/1/media_0.jpg", "/00000000-0000-4000-8000-000000000000/.system_generated/steps/1/notes.txt",
    ]);
  });

  it.runIf(process.platform === "darwin")("agy: an image served but never opened is not delivered", { timeout: 60_000 }, async () => {
    const r = await send("agy", { message: "mode:unopened look", attachments: [await upload()] });
    expect(last(r.events)).toMatchObject({ type: "error", code: "tool_violation" });
    expect(r.sent).not.toContain("Saw (but never opened)");
  });

  it("claude: a corrective retry after bare tool names still has to view every image, and keeps no text from the first attempt", { timeout: 60_000 }, async () => {
    const a = [await upload(), await upload(32, 32)];
    const r = await send("claude", { message: "mode:bare what are these?", attachments: a });
    expect(last(r.events)).toMatchObject({ type: "done", answer: expect.stringContaining("Saw them after the correction.") });
    const launches = r.runs.filter((x) => x.stdin);
    expect(launches).toHaveLength(2);
    expect(launches[1]!.resume).toBeTruthy();
    expect(launches[1]!.stdin).toContain("failed only because of their names");
    expect(r.runs.filter((x) => x.call).map((x) => [x.call, x.images])).toEqual([[{ attachments: [1, 2] }, 2]]);
    expect(r.sent).not.toContain("SECRET_HELD");
    for (const h of a) expect(() => media.ephemeralInfo(fixtureScope(), h, "attachment")).toThrow(media.EphemeralExpired);
  });

  it("claude: a cancelled run sends none of its held text and releases its images; a resend uploads them again", { timeout: 60_000 }, async () => {
    const a = [await upload(), await upload(32, 32)], before = records().length, stop = new AbortController();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const res = await chat.POST(post(`${srv.origin}/api/agent/chat`, { scope: LIB, context: CTX, model: MODELS.claude, message: "mode:hang look", attachments: a }, {}, stop.signal));
      expect(res.status).toBe(200);
      const stream = ndjson(res);
      await vi.waitFor(() => expect(records().slice(before).some((x) => x.hanging)).toBe(true), { timeout: 20_000, interval: 50 });
      stop.abort();
      const events = await stream.rest();
      expect(events.some((e) => e.type === "done")).toBe(false);
      expect(JSON.stringify(events)).not.toContain("SECRET_HELD");
    } finally { warn.mockRestore(); }
    await vi.waitFor(() => expect(agentGlobals().busy.size).toBe(0), { timeout: 20_000, interval: 50 });
    // Cancelled is a terminal outcome: the images go. The browser still has the picked files and uploads them again.
    for (const h of a) expect(() => media.ephemeralInfo(fixtureScope(), h, "attachment")).toThrow(media.EphemeralExpired);
    const stale = await send("claude", { message: "mode:all try again", attachments: a });
    expect([stale.status, stale.events[0]]).toEqual([410, { type: "error", code: "bad_input", message: new media.EphemeralExpired().message }]);
    const again = await send("claude", { message: "mode:all try again", attachments: [await upload(), await upload(32, 32)] });
    expect(last(again.events)).toMatchObject({ type: "done", answer: expect.stringContaining("Saw every image.") });
  });

  it("an attachment never takes the tray shortcut or a seat: the tray phrase runs the agent, a design loop seat refuses, a fenced run keeps view_items", { timeout: 60_000 }, async () => {
    const a = [await upload()];
    const tray = await send("claude", { message: "show my recent saves", attachments: a });
    expect(last(tray.events)).toMatchObject({ type: "done", answer: expect.stringContaining("Saw every image.") });
    expect(tray.runs.filter((r) => r.stdin)).toHaveLength(1);
    expect(tray.runs.filter((r) => r.call).map((r) => r.images)).toEqual([1]);

    const { runChat, allowedTools } = await import("@/agent-server/runner");
    const { fencedTools } = await import("@/agent-server/fence");
    const { ChatRequestSchema } = await import("@stash/schema");
    getStore(fixtureScope()).registerCanvas("attach-seat", "Seat");
    const b = await upload(), loopId = "l_0123456789abcdef0123456789abcdef", key = "canvas:attach-seat";
    const req = ChatRequestSchema.parse({ scope: { type: "canvas", canvasId: "attach-seat" }, model: MODELS.claude, context: { surface: "canvas", selectedNodeIds: [], itemIds: [] }, message: "mode:all", attachments: [b] });
    agentGlobals().loops.set(key, { loopId, storeScope: fixtureScope(), stop: () => {}, lock: null } as never);
    try {
      expect(() => runChat(fixtureScope(), req, { apiBase: srv.origin, signal: new AbortController().signal, seat: { loopId, seat: 1, round: 1, rounds: 1, lane: { x: 0, y: 0 }, ownFrames: [], peers: [] } as never }))
        .toThrow(expect.objectContaining({ status: 400, event: expect.objectContaining({ message: "A design loop seat cannot take attached images." }) }));
    } finally { agentGlobals().loops.delete(key); }
    // The seat refusal bound nothing: the image is still free to send.
    expect(media.ephemeralInfo(fixtureScope(), b, "attachment").bytes).toBeGreaterThan(0);
    // A fenced run keeps view_items, so its attachments can be delivered; panels stay off for any attached run.
    expect(fencedTools(allowedTools(req, true, false)).has("view_items")).toBe(true);
  });

  it("the view route serves attachments only to the run they are bound to, outside the item budget", async () => {
    const h = await upload();
    const runId = `r_${"c".repeat(32)}`, scope = fixtureScope(), deliveries = new Map<string, number[]>();
    media.bindAttachments(scope, [h], runId);
    const run = { runId, scope: "library", agentName: "t", conversationId: "c", storeScope: scope, allowGeneration: false, maxGenerations: 0, generations: 0, sourceItemIds: new Set<string>(), tools: new Set(["view_items"]), views: 8, attachments: { handles: [h], deliveries, views: 0 }, push() {} };
    agentGlobals().runs.set(runId, run as never);
    try {
      const call = (body: unknown, id = runId) => view.POST(post(`${srv.origin}/api/agent/view`, body, { "x-stash-agent-run": id }));
      const ok = await call({ attachments: [1, 2] });
      const data = (await ok.json()) as { images: { attachment: number; data: string }[]; skipped: { attachment: number; reason: string }[]; delivery: string };
      expect([ok.status, data.images.map((i) => i.attachment), data.skipped]).toEqual([200, [1], [{ attachment: 2, reason: "there is no attachment 2; this message has 1" }]]);
      // Each call gets its own one-use delivery record, naming only what that call returned.
      expect([data.delivery, [...deliveries]]).toEqual([expect.stringMatching(/^dv_[0-9a-f]{32}$/), [[data.delivery, { positions: [1], hashes: [expect.stringMatching(/^[0-9a-f]{64}$/)] }]]]);
      // The item budget was already spent (views: 8): attachments do not use it, and the item path still refuses.
      expect((await call({ items: [{ itemId: "x" }] })).status).toBe(429);
      // Another run (with no attachments) and a foreign run id get nothing.
      expect((await call({ attachments: [1] }, `r_${"d".repeat(32)}`)).status).toBe(403);
      // A run without view_items cannot use the attachment path either.
      run.tools = new Set(["search_library"]);
      expect((await call({ attachments: [1] })).status).toBe(403);
      run.tools = new Set(["view_items"]);
      for (let i = 1; i < 8; i++) expect((await call({ attachments: [1] })).status).toBe(200);
      expect((await call({ attachments: [1] })).status).toBe(429);
    } finally { agentGlobals().runs.delete(runId); media.releaseRunAttachments(runId); }
  });

  it("no attachment ever becomes a library item or a media file", async () => {
    const before = { items: (getStore(fixtureScope()).prepare("SELECT count(*) AS n FROM items WHERE workspace_id=:workspace").get() as { n: number }).n, files: mediaFiles() };
    const r = await send("claude", { message: "mode:all", attachments: [await upload()] });
    expect(last(r.events)).toMatchObject({ type: "done" });
    expect({ items: (getStore(fixtureScope()).prepare("SELECT count(*) AS n FROM items WHERE workspace_id=:workspace").get() as { n: number }).n, files: mediaFiles() }).toEqual(before);
  });
});
