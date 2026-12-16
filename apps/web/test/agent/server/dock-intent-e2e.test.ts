// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
import { startTestSync, withFixtureDoc, fixtureGrant, reserveTestPort } from "../../../../sync/test/fixture";
/**
 * Dock intent (brief 2026-12-08, amendment after the Neon audit), end to end through the chat route, the real stash MCP
 * server and the site routes, over a loopback bridge like e2e.test.ts:
 * - decision 4: the run context names the make this conversation last built (frameId, makeId, rev) on a resumed turn,
 *   and a follow-up build_site into it writes rev 2 in the same frame; a deleted frame or another selected frame wins;
 * - decision 6: items the agent found with search_library in this run are allowed site sources on a fresh canvas;
 *   a mock placeholder is not.
 */
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatEvent } from "@stash/schema";
import { FAKE, ndjson, post, tempStore, withApproval } from "./helpers";

const dir = tempStore("dock-intent-e2e");
const { createFrame, listFrames, remove } = await import("@stash/doc");
const { getStore, MakeStore } = await import("@stash/data");
const chat = await import("@/app/api/agent/chat/route");
const generate = await import("@/app/api/generate/route");
const makes = await import("@/app/api/makes/route");
const makeOne = await import("@/app/api/makes/[makeId]/route");
const siteState = await import("@/app/api/makes/[makeId]/site/route");
const siteBuild = await import("@/app/api/makes/[makeId]/site/build/route");
const { settleJobs, agentStore } = await import("@/agent-server/state");
const { listItems } = await import("@/library/server/catalog");
const { isPlaceholderItem, recentSourceSet } = await import("@/agent-server/placeholders");
const { findItem } = await import("@/library/server/catalog");
const { resolveSiteMedia } = await import("@/maker/site/resolve");

/** A library or user image whose media is a local file a site build can copy (Neon review WARN 3). */
function realLocalImage(): string {
  const store = getStore(fixtureScope());
  const hit = listItems({ limit: 500 } as never, store).items.find(
    (i) => i.kind === "image" && !isPlaceholderItem(fixtureScope(), i.id) && resolveSiteMedia({ itemId: i.id, part: null }, (id) => findItem(id, store), store, "image"),
  );
  if (!hit) throw new Error("the data home needs a local image item");
  return hit.id;
}

let sync: Awaited<ReturnType<typeof startTestSync>>;
let http: Server;
let httpLease: Awaited<ReturnType<typeof reserveTestPort>>;
let origin = "";

async function route(req: Request): Promise<Response> {
  const path = new URL(req.url).pathname;
  if (/^\/api\/canvases\/[^/]+\/sync-grant$/.test(path)) {
    const grant = fixtureGrant(path.split("/")[3]!);
    return Response.json({ token: grant.token, documentName: grant.name, expiresAt: grant.expiresAt });
  }
  const params = (makeId: string) => ({ params: Promise.resolve({ makeId }) });
  if (path === "/api/makes" && req.method === "POST") return makes.POST(req);
  let m = /^\/api\/makes\/([^/]+)$/.exec(path);
  if (m && req.method === "DELETE") return makeOne.DELETE(req, params(m[1]!));
  m = /^\/api\/makes\/([^/]+)\/site$/.exec(path);
  if (m) return siteState.GET(req, params(m[1]!));
  m = /^\/api\/makes\/([^/]+)\/site\/build$/.exec(path);
  if (m) return siteBuild.POST(req, params(m[1]!));
  return Response.json({ error: "not found" }, { status: 404 });
}

beforeAll(async () => {
  sync = await startTestSync({ dbPath: join(dir, "canvas.db") });
  process.env.STASH_SYNC_URL = `ws://127.0.0.1:${sync.port}`;
  http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
    const r = await route(new Request(`${origin}${req.url}`, { method: req.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined }));
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  httpLease = await reserveTestPort();
  await new Promise<void>((r) => http.listen(httpLease.port, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
}, 70000); // Can wait for two isolated port leases.

afterAll(async () => {
  await settleJobs();
  await new Promise((r) => http.close(r));
  httpLease?.release();
  await sync.stop();
  rmSync(dir, { recursive: true, force: true });
});

const runs = () =>
  readFileSync(join(dir, "agent-work", "runs.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { argv: string[]; stdin: string });
const block = (stdin: string) => JSON.parse(stdin.slice(stdin.indexOf("<untrusted_context>") + 19, stdin.indexOf("</untrusted_context>")).trim());

function turn(bin: string, canvasId: string, opts: { conversationId?: string; selectedNodeIds?: string[]; message?: string } = {}, signal?: AbortSignal) {
  fixtureScope(canvasId);
  process.env.STASH_CLAUDE_BIN = FAKE(bin);
  return chat.POST(
    new Request(`${origin}/api/agent/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scope: { type: "canvas", canvasId },
        message: opts.message ?? "Make the mobile site now of the prompt you created.",
        context: { surface: "canvas", selectedNodeIds: opts.selectedNodeIds ?? [], itemIds: [] },
        ...(opts.conversationId ? { conversationId: opts.conversationId } : {}),
      }),
      ...(signal ? { signal } : {}),
    }),
  );
}

type BuildOut = { makeId: string; frameId: string; frameCreated: boolean; rev: number };
const buildOf = (events: ChatEvent[]) => {
  const r = events.find((e): e is Extract<ChatEvent, { type: "tool_result" }> => e.type === "tool_result" && e.name === "build_site");
  expect(r, JSON.stringify(events.filter((e) => e.type === "error" || e.type === "tool_result"))).toBeTruthy();
  expect(r!.ok, r!.error ?? "").toBe(true);
  return r!;
};
const siteFrames = (canvasId: string) => withFixtureDoc(sync.hocuspocus, canvasId, (doc) => listFrames(doc).filter((f) => f.makeType === "site"));
const makeOf = (makeId: string) => new MakeStore(getStore(fixtureScope())).get(makeId)!;

// CI has no stash-library-data (see tools/ci/needs-library-web.txt): the tests that read a real library item skip there.
const noLibrary = process.env.STASH_CI_NO_LIBRARY === "1";

describe("follow-ups revise the make this conversation built (decision 4, audit F2)", () => {
  it("a resumed turn names frameId, makeId and rev, and build_site writes rev 2 into the same frame", { timeout: 60_000 }, async () => {
    const CANVAS = "intent-e2e-follow";
    const first = await ndjson(await turn("site", CANVAS)).rest();
    buildOf(first);
    const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    const frames1 = await siteFrames(CANVAS);
    expect(frames1).toHaveLength(1);
    const made = makeOf(frames1[0]!.makeId!);
    expect(made.rev).toBe(1);

    const second = await ndjson(await turn("site", CANVAS, { conversationId })).rest();
    buildOf(second);
    const run = runs().at(-1)!;
    expect(run.argv).toContain("--resume");
    expect(block(run.stdin).lastBuilt).toMatchObject({ frameId: frames1[0]!.id, makeId: made.id, makeType: "site", rev: 1 });
    const frames2 = await siteFrames(CANVAS);
    expect(frames2.map((f) => f.id)).toEqual([frames1[0]!.id]);
    expect(makeOf(made.id).rev).toBe(2);
  });

  // Neon review NIT 2 (audit D2): a provider switch starts a fresh session; the context still names the last build.
  it("after a provider switch (no --resume) the context still names frameId, makeId and rev, and rev 2 lands in the same frame", { timeout: 60_000 }, async () => {
    const CANVAS = "intent-e2e-switch";
    const first = await ndjson(await turn("site", CANVAS)).rest();
    buildOf(first);
    const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    const [built] = await siteFrames(CANVAS);
    const made = makeOf(built!.makeId!);
    // The last turn ran on another provider: its session cannot be resumed by the Claude CLI.
    agentStore(fixtureScope()).setAgentSession(conversationId, "gpt-6.3-astra", "0a1b2c3d-0000-4000-8000-000000000001");

    const second = await ndjson(await turn("site", CANVAS, { conversationId })).rest();
    buildOf(second);
    const run = runs().at(-1)!;
    expect(run.argv).not.toContain("--resume");
    expect(block(run.stdin).lastBuilt).toMatchObject({ frameId: built!.id, makeId: made.id, makeType: "site", rev: 1 });
    expect((await siteFrames(CANVAS)).map((f) => f.id)).toEqual([built!.id]);
    expect(makeOf(made.id).rev).toBe(2);
  });

  it("a deleted frame or another selected frame wins over the last built one", { timeout: 60_000 }, async () => {
    const CANVAS = "intent-e2e-yield";
    const first = await ndjson(await turn("site", CANVAS)).rest();
    buildOf(first);
    const conversationId = (first[0] as Extract<ChatEvent, { type: "start" }>).conversationId;
    const [built] = await siteFrames(CANVAS);

    // The user selects a different frame: the selection wins, so the run context names no last-built frame.
    const other = await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => createFrame(doc, { makeType: "site", presetId: "site-phone", x: 3000, y: 0 }, "local-user"));
    await ndjson(await turn("ok", CANVAS, { conversationId, selectedNodeIds: [other] })).rest();
    expect(block(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();

    // Selecting the built frame itself keeps it.
    await ndjson(await turn("ok", CANVAS, { conversationId, selectedNodeIds: [built!.id] })).rest();
    expect(block(runs().at(-1)!.stdin).lastBuilt).toMatchObject({ frameId: built!.id });

    // The built frame is deleted: nothing to revise.
    await withFixtureDoc(sync.hocuspocus, CANVAS, (doc) => remove(doc, [built!.id], "local-user"));
    await ndjson(await turn("ok", CANVAS, { conversationId })).rest();
    expect(block(runs().at(-1)!.stdin).lastBuilt ?? null).toBeNull();
  });
});

describe("items found with search_library are site sources (decision 6, audit F4)", () => {
  it("the set keeps the last 200 unique ids; a repeat moves to the end (Neon review WARN 3)", () => {
    const ids = Array.from({ length: 250 }, (_, i) => `lib-x${i}`);
    const set = recentSourceSet(fixtureScope(), [...ids, "lib-x10"]);
    // x0..x249 keep x50..x249; the late x10 comes back at the end and pushes out x50.
    expect(set.size).toBe(200);
    expect(set.has("lib-x50")).toBe(false);
    expect(set.has("lib-x51")).toBe(true);
    expect([...set].at(-1)).toBe("lib-x10");
    // A repeat moves to the end instead of growing the set.
    set.add("lib-x51");
    expect(set.size).toBe(200);
    expect([...set].at(-1)).toBe("lib-x51");
    expect(set.has("lib-x52")).toBe(true);
    set.add("lib-new");
    expect(set.has("lib-x52")).toBe(false);
  });

  it.skipIf(noLibrary)("on a fresh canvas a found library image builds into the site; a found mock placeholder is refused", { timeout: 60_000 }, async () => {
    const res = await generate.POST(post("/api/generate", await withApproval({ mode: "generate", prompt: "a mock chair", maxCredits: 1, sources: [] })));
    expect(res.status).toBe(202);
    const mockItem = ((await res.json()) as { job: { itemId: string } }).job.itemId;
    await settleJobs();

    const CANVAS = "intent-e2e-sources";
    const make = new MakeStore(getStore(fixtureScope(CANVAS))).ensure({ canvasId: CANVAS, frameId: "f_src", makeType: "site", title: "Sources" });
    const stop = new AbortController();
    const image = realLocalImage();
    const stream = ndjson(await turn("search", CANVAS, { message: `find coffee images ids:${image},lib-item-ghost,${mockItem}` }, stop.signal));
    const start = (await stream.next()) as Extract<ChatEvent, { type: "start" }>;
    await stream.until((e) => e.type === "tool_result");
    // Every agent build sends the rev it read, 0 included (S3b-1 fix batch, BLOCK 5).
    const spec = (itemId: string) => ({
      source: "spec",
      expectRev: 0,
      spec: { title: "Sources", lang: "en", palette: [], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ name: "Pic", html: `<img src="stash:${itemId}" alt="x">` }] }] },
    });
    const call = (itemId: string) =>
      siteBuild.POST(post(`/api/makes/${make.id}/site/build`, spec(itemId), { "x-stash-agent-run": start.runId }), { params: Promise.resolve({ makeId: make.id }) });
    const ok = await call(image);
    expect(ok.status, await ok.clone().text()).toBe(200);
    const built = (await ok.json()) as { version: { rev: number; warnings: string[] } };
    expect(built.version.rev).toBe(1);
    expect(built.version.warnings.filter((w) => /not available/.test(w))).toEqual([]);
    expect(new MakeStore(getStore(fixtureScope())).get(make.id)?.madeFrom).toEqual(expect.arrayContaining([expect.objectContaining({ itemId: image })]));
    const refused = await call(mockItem);
    expect(refused.status).toBe(403);
    // An id the catalog does not resolve is not a found item (the current turn uses the resolved result cards).
    const ghost = await call("lib-item-ghost");
    expect(ghost.status).toBe(403);
    stop.abort();
    await stream.rest();
  });

  it.skipIf(noLibrary)("a library item found in an earlier turn of the conversation is still a site source (replay 2026-12-09)", { timeout: 60_000 }, async () => {
    const CANVAS = "intent-e2e-sources-2";
    const make = new MakeStore(getStore(fixtureScope(CANVAS))).ensure({ canvasId: CANVAS, frameId: "f_src2", makeType: "site", title: "Sources" });
    // A real library item: the stored tool_result keeps only ids the catalog resolves.
    const found = listItems({ limit: 50 } as never, getStore(fixtureScope())).items.find((i) => !isPlaceholderItem(fixtureScope(), i.id))!.id;
    const first = new AbortController();
    const one = ndjson(await turn("search", CANVAS, { message: `find coffee images ids:${found}` }, first.signal));
    const start1 = (await one.next()) as Extract<ChatEvent, { type: "start" }>;
    await one.until((e) => e.type === "tool_result");
    first.abort();
    await one.rest();

    const second = new AbortController();
    const two = ndjson(await turn("search", CANVAS, { conversationId: start1.conversationId, message: "now build it ids:none" }, second.signal));
    const start2 = (await two.next()) as Extract<ChatEvent, { type: "start" }>;
    await two.until((e) => e.type === "tool_result");
    const spec = {
      source: "spec",
      expectRev: 0,
      spec: { title: "Sources", lang: "en", palette: [], fontItemIds: [], mode: "static", pages: [{ path: "index", title: "Home", sections: [{ name: "Pic", html: `<img src="stash:${found}" alt="x">` }] }] },
    };
    const res = await siteBuild.POST(post(`/api/makes/${make.id}/site/build`, spec, { "x-stash-agent-run": start2.runId }), { params: Promise.resolve({ makeId: make.id }) });
    expect(res.status, await res.clone().text()).toBe(200);
    second.abort();
    await two.rest();
  });
});
