// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatEventSchema, ConversationResponseSchema, ConversationsResponseSchema } from "@stash/schema";
import { BASE, FAKE, ndjson, post, tempStore } from "./helpers";
import { fixtureScope } from "../../fixture-store";

tempStore("telemetry-audit");
process.env.STASH_ENABLE_BYOA = "1";
const { GET: thread } = await import("@/app/api/agent/conversations/[id]/route");
const { GET: listConvs } = await import("@/app/api/agent/conversations/route");
const { GET, POST } = await import("@/app/api/agent/telemetry/route");
const { POST: chat } = await import("@/app/api/agent/chat/route");
const { POST: mcp } = await import("@/app/api/agent/connect/mcp/route");
const { manage, beginMcp, work, authenticate } = await import("@/agent-server/connect/broker");
const { runChat, sessionProvider } = await import("@/agent-server/runner");
const { runnerAvailability } = await import("@/agent-server/models");
const { agentServerConfig } = await import("@/agent-server/config");
const { agentGlobals } = await import("@/agent-server/state");
const { localLogHost, telemetry } = await import("@/agent-server/telemetry");
const { firstParams, guarded, isJsonRequest, readJson, rejectForeignCaller } = await import("@/library/server/http");
const { creditsOf, HIGGSFIELD_IMAGE_MODELS } = await import("@/agent-server/providers/higgsfield");
const { kiePollMs } = await import("@/agent-server/providers/kie");
const { abortError, inspectImage, ProviderError } = await import("@/agent-server/providers/types");
const { checkRunSources, MAX_OPEN_JOBS, startJob } = await import("@/agent-server/jobs");
const { canvasEntries, digestCutNote } = await import("@/agent-server/inspiration");
const { addLayer, createCanvasDoc, createFrame } = await import("@stash/doc");

const host = new URL(BASE).host, path = "/api/agent/telemetry";
const report = { kind: "difficult", feature: "Job lookup", what: "Cannot see job", idea: "Show access rules" } as const;
const read = (id: string, q = "") => thread(new Request(`${BASE}/api/agent/conversations/${id}${q}`, { headers: { host } }), { params: Promise.resolve({ id }) });
const readLog = (q = "") => GET(new Request(BASE + path + q, { headers: { host } }));
const pairing = (kind: "mcp" | "observer" | "companion") => { const c = manage("local", { action: "create", kind, name: "fixture", scope: kind === "observer" ? { type: "canvas", canvasId: "fixture" } : { type: "library" } }); if (!("token" in c) || !c.token) throw Error("No pairing"); return c; };
const call = (token: string) => post("/api/agent/connect/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "report_friction", arguments: report } }, { host, authorization: "Bearer " + token, accept: "application/json, text/event-stream" });
const libReq = { scope: { type: "library" as const }, message: "Find a reference", context: { surface: "library" as const, selectedNodeIds: [] as string[], itemIds: [] as string[] } };
const send = () => chat(post("/api/agent/chat", libReq));

const origUser = process.env.USER;
afterEach(() => { if (origUser === undefined) delete process.env.USER; else process.env.USER = origUser; vi.unstubAllEnvs(); });

describe("audit helpers, providers, intake & canvas digest cut notes", () => {
  it("validates foreign callers, JSON bodies, firstParams, guarded, providers, WebP, abortError, and chat intake", async () => {
    const req = (headers: Record<string, string>, body?: string) => new Request("http://127.0.0.1:5330/api/boards", { method: "POST", headers, body });
    expect([rejectForeignCaller(req({ host: "127.0.0.1:5330", origin: "http://127.0.0.1:5330", "sec-fetch-site": "same-origin" })), rejectForeignCaller(req({}))]).toEqual([null, null]);
    for (const h of [{ host: "127.0.0.1:5330", origin: "http://127.0.0.1:3000" }, { host: "localhost:5330", origin: "http://127.0.0.1:5330" }, { host: "127.0.0.1:5330", "sec-fetch-site": "same-site" }, { host: "evil.example@127.0.0.1:5330" }, { host: "127.0.0.1:5330", origin: "http://evil.example@127.0.0.1:5330" }] as Record<string, string>[]) expect(rejectForeignCaller(req(h))?.status).toBe(403);

    expect([isJsonRequest(req({ "content-type": "application/json; charset=utf-8" })), isJsonRequest(req({ "content-type": "text/plain" })), await readJson(req({ "content-type": "application/json" }, '{"a":1}')), await readJson(req({ "content-type": "text/plain" }, '{"a":1}')), await readJson(req({ "content-type": "application/json" }, JSON.stringify({ s: "x".repeat(2000) })), 1000), await readJson(req({ "content-type": "application/json" }, "{bad"))]).toEqual([true, false, { a: 1 }, null, null, null]);
    expect([creditsOf(2), creditsOf("1.5"), creditsOf(null), creditsOf(""), creditsOf(-1), creditsOf("2 credits"), HIGGSFIELD_IMAGE_MODELS.has("nano_banana_2"), HIGGSFIELD_IMAGE_MODELS.has("seedance_2")]).toEqual([2, 1.5, null, null, null, null, true, false]);
    expect([kiePollMs(undefined), kiePollMs(""), kiePollMs("0"), kiePollMs("-5"), kiePollMs("500")]).toEqual([3000, 3000, 3000, 3000, 500]);

    const b = Buffer.alloc(32); b.write("RIFF", 0, "ascii"); b.writeUInt32LE(23, 4); b.write("WEBPVP8X", 8, "ascii"); b.writeUIntLE(63, 24, 3); b.writeUIntLE(31, 27, 3);
    expect(inspectImage(new Uint8Array(b))).toEqual({ mime: "image/webp", width: 64, height: 32 });
    b.writeUInt32LE(22, 4); expect(inspectImage(new Uint8Array(b))).toBeNull();

    const c1 = new AbortController(), c2 = new AbortController(); c1.abort(new ProviderError("provider_timeout", "deadline")); c2.abort();
    expect([abortError(c1.signal).code, abortError(c2.signal).code]).toEqual(["provider_timeout", "canceled"]);

    let refreshed = 0;
    const run = { sourceItemIds: new Set(["u_" + "a".repeat(32)]), refreshSources: async () => void refreshed++ } as import("@/agent-server/state").LiveRun;
    await expect(checkRunSources(run, [{ itemId: "u_" + "a".repeat(32) }])).resolves.toBeUndefined();
    expect(refreshed).toBe(0);
    await expect(checkRunSources(run, [{ itemId: "lib-private" }])).rejects.toThrow(/selected/);
    expect(refreshed).toBe(1);

    const g = agentGlobals(); g.recovered = true;
    const held = Array.from({ length: MAX_OPEN_JOBS }, (_, i) => `g_cap_${i}`);
    for (const id of held) g.jobs.set(id, new Promise<void>(() => {}));
    try { expect([(await startJob(fixtureScope(), { mode: "generate", prompt: "x", sources: [], maxCredits: 1 } as never, { requestedBy: "user" } as never).catch((e) => e)).status, g.starting]).toEqual([429, 0]); } finally { for (const id of held) g.jobs.delete(id); }

    const body = JSON.stringify(libReq), gone = new AbortController(); gone.abort();
    expect((await chat(new Request("http://127.0.0.1:5330/api/agent/chat", { method: "POST", headers: { "content-type": "text/plain" }, body }))).status).toBe(415);
    const aborted = await chat(new Request("http://127.0.0.1:5330/api/agent/chat", { method: "POST", headers: { "content-type": "application/json" }, body, signal: gone.signal }));
    expect([aborted.status, JSON.parse((await aborted.text()).trim())]).toEqual([499, expect.objectContaining({ type: "error", code: "stopped" })]);

    expect(firstParams(new URLSearchParams("q=red&q=blue&sort=new"))).toEqual({ q: "red", sort: "new" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const r500 = await guarded(async () => { throw new Error("secret"); })();
      expect([r500.status, await r500.json(), await guarded(() => new Response("ok"))().then((r) => r.text())]).toEqual([500, { error: "internal error" }, "ok"]);
    } finally { errSpy.mockRestore(); }
  });

  it("checks sessionProvider, Claude USER availability, and unlisted frame layers in canvas digest cut notes", () => {
    expect([sessionProvider("gpt-6.2-sol"), sessionProvider("gpt-6.3-astra"), sessionProvider("claude-sonnet-5-6"), sessionProvider("claude-opus-5-5"), sessionProvider(null), sessionProvider("not-a-model")]).toEqual(["gpt", "gpt", "claude", "claude", "claude", null]);
    const cfg = { ...agentServerConfig(), claudeBin: process.execPath };
    process.env.USER = "someone"; expect(runnerAvailability("claude-cli", cfg)).toEqual({ available: true, reason: null });
    for (const v of [undefined, "  "]) {
      if (v === undefined) delete process.env.USER; else process.env.USER = v;
      expect(runnerAvailability("claude-cli", cfg)).toEqual({ available: false, reason: "The Claude CLI needs USER to find its login. Set that server environment variable and restart." });
    }

    const addLayers = (doc: ReturnType<typeof createCanvasDoc>, frameId: string, n: number, tag: string) => {
      for (let i = 0; i < n; i++) addLayer(doc, { frameId, itemId: `${tag}${i}`, itemKind: "image", media: { root: "store", path: `syn/${i}.jpg` }, mediaKind: "image", x: i, y: 0, width: 80, height: 80, fit: "contain", name: `L ${i}` }, "local-user");
    };
    const doc = createCanvasDoc(), one = createCanvasDoc();
    addLayers(doc, createFrame(doc, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, "local-user"), 45, "a");
    for (let f = 0; f < 50; f++) addLayers(doc, createFrame(doc, { makeType: "board" as never, presetId: "board-free", x: 0, y: 1000 * (f + 1) }, "local-user"), 1, `f${f}_`);
    addLayers(one, createFrame(one, { makeType: "board" as never, presetId: "board-free", x: 0, y: 0 }, "local-user"), 45, "b");
    expect([canvasEntries(doc).filter((e) => e.unlisted).map((e) => e.itemId), canvasEntries(one).filter((e) => e.unlisted).map((e) => e.itemId)]).toEqual([Array.from({ length: 45 }, (_, i) => `a${i}`), ["b40", "b41", "b42", "b43", "b44"]]);

    const all = digestCutNote("canvas", 40, 45, { canvasTotal: 45, unlistedOmitted: 5 });
    expect(all).not.toMatch(/call get_canvas/);
    expect(all).toContain("the remaining 5 are frame layers past what get_canvas lists (40 layers per frame, the latest 50 frames) and cannot be listed");
    expect(digestCutNote("canvas", 30, 45, { canvasTotal: 45, unlistedOmitted: 5 })).toContain("call get_canvas to read the rest; 5 of them are frame layers past what get_canvas lists");
    expect(digestCutNote("canvas", 30, 45, { canvasTotal: 45 })).toBe(" The digest shows 30 of 45 (15 more not listed here; the canvas does not end at 30 — call get_canvas to read the rest).");
  });
});

describe("telemetry routes, Connect/stdio reporting, redaction & retention", () => {
  it("validates conversation scope/run state, host/field bounds, observer/revoked/Connect/companion filing, and redaction", async () => {
    const rMiss = await read("missing");
    expect([rMiss.status, (await rMiss.json()).error]).toEqual([400, expect.stringMatching(/scope is required.*\?scope=library.*\?scope=canvas:<id>/)]);

    for await (const ev of runChat(fixtureScope(), { ...libReq, message: "Sort recent saves" }, { apiBase: BASE, signal: new AbortController().signal })) if (ev.type === "start") {
      expect((await (await listConvs(new Request(`${BASE}/api/agent/conversations?scope=library`, { headers: { host } }))).json()).conversations[0].run.id).toBe(ev.runId);
      expect((await (await read(ev.conversationId, "?scope=library")).json()).run).toMatchObject({ id: ev.runId, state: "finished", reason: "finished", endedAt: expect.any(String) });
    }

    expect([localLogHost("remote.test"), (await POST(post(path, report, { host: "remote.test" }))).status, (await GET(new Request(BASE + path, { headers: { host: "remote.test" } }))).status, (await POST(post(path, { ...report, idea: " " }, { host }))).status]).toEqual([false, 403, 403, 400]);
    for (const [k, sz] of Object.entries({ feature: 81, what: 601, idea: 601, agent: 61, model: 61, canvasId: 65 })) {
      const r = await POST(post(path, { ...report, [k]: "z".repeat(sz) }, { host }));
      expect([r.status, (await r.json()).error], k).toEqual([400, expect.stringContaining(k)]);
    }

    const obs = pairing("observer");
    await expect(beginMcp(call(obs.token!), true)).rejects.toMatchObject({ status: 401 });
    expect((await POST(post(path, report, { host, authorization: "Bearer " + obs.token }))).status).toBe(403);
    expect((await (await readLog("?door=observer")).json()).records[0]).toMatchObject({ door: "observer", driver: "observer" });

    const rev = pairing("mcp"), pend = await beginMcp(call(rev.token!), true);
    try { manage("local", { action: "revoke", id: pend.connection.id }); expect(() => pend.connection.budget.telemetry!.report(report)).toThrow(); expect((await mcp(call(rev.token!))).status).toBe(401); } finally { pend.release(); }

    process.env.STASH_WEB_PORT = "5560";
    expect((await (await mcp(call(pairing("mcp").token!))).json()).result.content[0].text).toContain('"id"');
    const worker = authenticate(call(pairing("companion").token!), "companion");
    manage("local", { action: "send", id: worker.id, message: "private-job-input" });
    work(worker, { action: "poll" });
    const jobId = worker.job!.id, app = work(worker, { action: "approve", jobId, driver: "agy" });
    if (!("token" in app) || !app.token) throw Error("no run");
    expect((await mcp(call(app.token))).status).toBe(200);
    work(worker, { action: "finish", jobId, ok: true, text: "private-job-output" });
    const comp = await (await readLog("?door=companion&kind=difficult")).json();
    expect(comp.records[0]).toMatchObject({ runId: jobId, state: "finished", driver: "agy", idea: report.idea });
    expect(JSON.stringify(comp)).not.toContain("private-job");

    const rRed = await POST(post(path, { ...report, what: "data:image/png;base64,hidden", idea: "Bearer hidden" }, { host }));
    expect(rRed.status).toBe(201);
    expect(JSON.parse(await (await readLog("?door=browser&kind=difficult&limit=1&since=2020-01-01T00:00:00Z&format=jsonl")).text())).toMatchObject({ id: (await rRed.json()).id, what: "[redacted]", idea: "[redacted]" });
    const ids = ["c", "r", "m", "g"].map((p) => p + "_" + "a".repeat(32)).join(" ") + " 12345678-1234-1234-1234-123456789abc";
    await POST(post(path, { ...report, what: ids, idea: ids + " " + "x".repeat(43) }, { host }));
    expect((await (await readLog("?door=browser&kind=difficult")).json()).records[0]).toMatchObject({ what: ids, idea: "[redacted]" });
    await POST(post(path, { ...report, what: "r_" + "a".repeat(41), idea: "x".repeat(43) }, { host }));
    expect((await (await readLog("?door=browser&kind=difficult")).json()).records[0]).toMatchObject({ what: "[redacted]", idea: "[redacted]" });
  });

  it("records stdio friction, exposes failures/busy handles, checks USER/LOGNAME, and enforces bounds/retention/restart cleanup", { timeout: 15_000 }, async () => {
    process.env.STASH_CLAUDE_BIN = FAKE("telemetry");
    for await (const ev of runChat(fixtureScope(), { ...libReq, message: "private-chat-input" }, { apiBase: BASE, signal: new AbortController().signal })) if (ev.type === "error") throw Error(ev.code ?? "error");
    const chatLog = await (await readLog("?door=chat")).json();
    expect(chatLog.records).toContainEqual(expect.objectContaining({ tool: "generate_image", ok: false, friction: true, unreported: false }));
    expect(chatLog.records).toContainEqual(expect.objectContaining({ kind: "blocked", idea: expect.stringContaining("approval") }));
    expect(JSON.stringify(chatLog)).not.toMatch(/fixture-private-input|private-chat-input/);

    process.env.STASH_CLAUDE_BIN = FAKE("two-errors");
    const done = ChatEventSchema.parse((await ndjson(await send()).rest()).at(-1)), outcome = { toolCalls: 2, toolErrors: 2, failedTools: ["search_library", "get_item"] };
    expect(done).toMatchObject({ type: "done", ...outcome });
    if (done.type !== "done") throw Error("missing done");
    const detail = ConversationResponseSchema.parse(await (await read(done.conversationId, "?scope=library")).json());
    expect(detail.run).toMatchObject({ state: "finished", ...outcome });
    expect(ConversationsResponseSchema.parse(await (await listConvs(new Request(`${BASE}/api/agent/conversations?scope=library`, { headers: { host } }))).json()).conversations.find((c) => c.id === done.conversationId)?.run).toEqual(detail.run);

    process.env.STASH_CLAUDE_BIN = FAKE("ok");
    const first = ndjson(await send()), runs = agentGlobals().runs, live = Array.from(runs.values())[0]!, foreign = { ...live, scope: "canvas:foreign", runId: "foreign", conversationId: "other" };
    runs.delete(live.runId); runs.set(foreign.runId, foreign); runs.set(live.runId, live);
    try {
      const busy = await send(); expect(busy.status).toBe(409);
      const ev = ChatEventSchema.parse(await busy.json());
      expect(ev).toMatchObject({ code: "busy", runId: live.runId, conversationId: live.conversationId, startedAt: expect.any(String) });
      expect((await (await readLog("?door=chat&kind=run")).json()).records.find((r: { id: string }) => r.id === live.runId)?.startedAt).toEqual(ev.type === "error" ? ev.startedAt : null);
      expect((await first.rest())[0]).toMatchObject({ type: "start", runId: live.runId });
      expect((await (await read(live.conversationId, "?scope=library")).json()).run).toMatchObject({ id: live.runId, state: "finished" });
    } finally { runs.delete(foreign.runId); await first.rest(); }

    vi.stubEnv("USER", undefined); const noUser = await send();
    expect([noUser.status, await ndjson(noUser).rest()]).toEqual([503, [expect.objectContaining({ code: "spawn_failed", message: expect.stringContaining("USER") })]]);
    vi.unstubAllEnvs(); vi.stubEnv("LOGNAME", undefined); const noLog = await send();
    expect([noLog.status, (await ndjson(noLog).rest())[0]]).toEqual([200, expect.objectContaining({ type: "start" })]);
    vi.unstubAllEnvs();

    const iso = telemetry("isolated"), uRun = { id: "unit-run", door: "chat", model: "fixture", driver: "fake", scope: "library", conversationId: "test" } as const;
    iso.start(uRun); expect(iso.latest("test")).toMatchObject({ state: "running", endedAt: null });
    iso.tool(uRun.id, "view_items", 123, "this run may call view_items at most 8 times; private");
    expect([iso.list({ kind: "unreported", limit: 10 }).length, iso.list({ kind: "friction", limit: 1 })[0]]).toEqual([1, expect.objectContaining({ durationMs: 123, error: "this run may call view_items at most 8 times" })]);
    for (let i = 0; i < 50; i++) expect(iso.report(uRun.id, report)).toBeTruthy();
    expect(iso.report(uRun.id, report)).toBeNull();
    iso.finish(uRun.id, "ceiling");
    expect([iso.latest("test"), iso.list({ kind: "unreported", limit: 10 }).length, telemetry("another").latest("test")]).toEqual([expect.objectContaining({ state: "killed", reason: "ceiling" }), 0, null]);
    // A run that recovery ends after a restart counts as cut off, not as an error or an unknown state.
    const restarted = telemetry("restarted"); restarted.start({ ...uRun, id: "restarted-run" }); restarted.finish("restarted-run", "server_restart");
    expect(restarted.latest("test")).toMatchObject({ state: "killed", reason: "server_restart", endedAt: expect.any(String) });

    const ret = telemetry("retention");
    for (let i = 0; i <= 2000; i++) { ret.start({ id: "sample-" + i, conversationId: "thread-" + i, door: "chat", model: "fixture", driver: "fake", scope: "library" }); if (!i) ret.report("sample-0", report); }
    expect([ret.latest("thread-0"), !!ret.latest("thread-1"), ret.list({ kind: "difficult", limit: 1 })]).toEqual([null, true, []]);

    const lim = telemetry("limit"); lim.start({ id: "cap", driver: "mcp", door: "connect-mcp", scope: "library", model: "unknown" }); lim.report("cap", report);
    for (let i = 0; i < 503; i++) lim.tool("cap", "get_item", 1);
    const lRows = lim.list({ limit: 1000 });
    expect([lRows.filter((r) => r.tool).length, lRows.filter((r) => r.kind === "limit").length, lRows[0]]).toEqual([500, 1, expect.objectContaining({ error: "Log limit reached" })]);

    const rst = telemetry("restart");
    for (const id of ["old", "current"]) rst.start({ id, driver: "mcp", door: "connect-mcp", scope: "library", model: "unknown" });
    (await import("@stash/data")).getIdentityStore().db.exec("UPDATE telemetry_runs SET startedAt='2000-01-01' WHERE id='old'");
    vi.resetModules();
    const fresh = (await import("@/agent-server/telemetry")).telemetry("restart").list({ limit: 10 });
    expect([fresh.find((r) => r.id === "old"), fresh.find((r) => r.id === "current")]).toEqual([expect.objectContaining({ state: "killed", reason: "server_restart" }), expect.objectContaining({ state: "running" })]);
  });
});
