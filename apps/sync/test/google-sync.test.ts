import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { AgentStore, buildUserItem, checkSyncGrant, endAbandonedAgentRuns, endAgentRun, mintSyncGrant, openIdentityStore, readAuthSession, signInGoogle, startAgentRun, Store } from "@stash/data";
import { canvasDocName, completeGeneration, ops, placeGenerationPlaceholder } from "@stash/doc";
import { withDoc } from "../src/server";
import { createHarness, pause, readStoredDoc, seedGoogleIdentity, until, type Frame } from "./harness";

vi.setConfig({ testTimeout: 40_000 });
const U = "local-user" as const, origin = "https://stash.example.test", host = new URL(origin).host, h = createHarness();
afterEach(h.cleanup);

async function fixture() {
  const f = seedGoogleIdentity(h.track, { subdocs: [["W1", "other", "abcdefgh"]] }), path = h.tempDb("google-sync-");
  const server = await h.start({
    identity: f.identity, mode: "google", canonicalOrigin: origin, dbPath: path,
    resolveItem: (id, scope) => (id === "private-one" && scope.workspaceId === "W1" ? { id, kind: "image" } : new Store(scope, f.db).getItem(id)),
  });
  return { ...f, server, path };
}
type GF = Awaited<ReturnType<typeof fixture>>;

const count = (db: import("node:sqlite").DatabaseSync) => db.prepare("SELECT COUNT(*) AS n FROM doc_updates").get()?.n;
const dataFrames = (frames: Frame[]) => frames.filter((f) => [0, 1, 4].includes(f.kind)).length;
const docName = (w: string, c: string) => canvasDocName(w, c);
const peer = (f: GF, name: string, token: string, headers: Record<string, string> = { host, origin }, frames?: Frame[]) =>
  h.connect(f.server.port, "same", { docName: name, token, websocketProvider: h.ws(f.server.port, headers, frames) });
const syncedBrowser = async (f: GF, user = "A", w = "W1", c = "same") => { const p = peer(f, docName(w, c), f.grant(user, w, c)!.token); await until(() => p.provider.isSynced, "synced", 4000); return p; };
const live = (f: GF, w = "W1", c = "same") => f.server.hocuspocus.documents.get(docName(w, c));
const itemNode = (f: GF, id: string) => ops.listItemNodes(live(f)! as unknown as Y.Doc).find((n) => n.id === id);
const place = (doc: Y.Doc, itemId: string, x = 0, y = 0) => ops.placeItem(doc, { itemId, itemKind: "image", x, y }, U);
const flushed = (p: ReturnType<typeof h.connect>, cond: () => boolean = () => true) => until(() => !p.provider.hasUnsyncedChanges && cond(), "flushed", 4000);
const meta = (d: Y.Doc, k: string) => d.getMap("meta").get(k);

const denySpecs: [string, (f: GF) => { n?: string; token?: string; headers?: Record<string, string> }][] = [
  ["empty", () => ({ token: "" })], ["malformed", () => ({ token: "short" })],
  ["expired", (f) => ({ token: f.grant("A", "W1", "same", Date.now() - 301_000)!.token })],
  ["revoked", (f) => { f.db.prepare("UPDATE sync_grants SET revoked_at=1").run(); return {}; }],
  ["workspace", () => ({ n: docName("W2", "same") })], ["canvas", () => ({ n: docName("W1", "other") })],
  ["session", (f) => { f.db.prepare("UPDATE sessions SET revoked_at=1 WHERE id='session-A'").run(); return {}; }],
  ["missing", (f) => { expect(f.grant("A", "W1", "missing")).toBeNull(); return { n: docName("W1", "missing") }; }],
  ["deleted", (f) => { const token = f.grant("A", "W1", "deleted")!.token; f.db.prepare("UPDATE canvases SET deleted_at='now' WHERE workspace_id='W1' AND id='deleted'").run(); return { token, n: docName("W1", "deleted") }; }],
  ["legacy", () => ({ n: "project:same" })], ["subdoc", () => ({ n: docName("W1", "same") + ":doc:abcdefgh" })],
  ["host", () => ({ headers: { host: "foreign.example.test", origin } })],
  ["origin", () => ({ headers: { host, origin: "https://foreign.example.test" } })], ["missing-origin", () => ({ headers: { host } })],
];

it.each(denySpecs)("denies %s without document/awareness frames or persisted rows", async (_, build) => {
  const f = await fixture(), frames: Frame[] = [], base = f.grant("A", "W1", "same")!.token, spec = build(f);
  const p = peer(f, spec.n ?? docName("W1", "same"), spec.token ?? base, spec.headers ?? { host, origin }, frames);
  await until(p.failed, "denied", 4000);
  expect([p.provider.isSynced, dataFrames(frames), count(f.server.db)]).toEqual([false, 0, 0]);
});

it("presence is invisible to unauthenticated sockets; logical docs admit independently", async () => {
  const f = await fixture(), frames: Frame[] = [], ws = h.ws(f.server.port, { host, origin }, frames);
  const a = h.connect(f.server.port, "same", { docName: docName("W1", "same"), token: f.grant("A", "W1", "same")!.token, websocketProvider: ws });
  await until(() => a.provider.isSynced, "A synced", 4000);
  a.provider.setAwarenessField("user", { name: "A" });
  await until(() => live(f)!.awareness.getStates().size > 0, "awareness", 4000);
  const raw = new globalThis.WebSocket(`ws://127.0.0.1:${f.server.port}`); h.track(() => raw.close());
  let messages = 0; raw.addEventListener("message", () => { messages++; });
  await until(() => raw.readyState === globalThis.WebSocket.OPEN, "raw open", 4000);
  a.provider.setAwarenessField("user", { name: "A changed" });
  const denied = h.connect(f.server.port, "same", { docName: docName("W2", "same"), token: f.grant("A", "W1", "same")!.token, websocketProvider: ws });
  await until(denied.failed, "W2 denied", 4000);
  expect(dataFrames(frames.filter((fr) => fr.name === docName("W2", "same")))).toBe(0);
  await pause(150);
  expect([messages, a.provider.isSynced, f.server.db.prepare("SELECT 1 FROM doc_updates WHERE workspace_id='W2'").get()]).toEqual([0, true, undefined]);
});

it("separates workspaces, checks references, enforces withDoc authority, and closes only removed member", async () => {
  const f = await fixture(), checked = checkSyncGrant(f.identity, f.grant("A", "W1", "other")!.token, "google")!;
  await expect(withDoc(f.server.hocuspocus, docName("W2", "other"), checked, () => null)).rejects.toThrow(/authority/);
  const a = await syncedBrowser(f, "A"), b = await syncedBrowser(f, "B"), other = await syncedBrowser(f, "B", "W2");
  a.doc.getMap("meta").set("A-only", "first");
  await flushed(a, () => meta(b.doc, "A-only") === "first");
  expect(meta(other.doc, "A-only")).toBeUndefined();
  place(a.doc, "private-one"); await until(() => ops.listItemNodes(b.doc).length === 1, "private-one synced", 4000);
  place(other.doc, "private-one"); await until(() => !live(f, "W2")?.getConnectionsCount(), "W2 refused", 4000);
  const revoking = Date.now();
  a.doc.getMap("meta").set("while-revoking", "not admitted");
  f.db.prepare("UPDATE workspace_members SET status='left',updated_at=? WHERE workspace_id='W1' AND user_id='A'").run(revoking);
  await until(() => live(f)!.getConnectionsCount() === 1, "A closed", 5000);
  expect(Date.now() - revoking).toBeLessThan(5000);
  a.doc.getMap("meta").set("after-close", "not admitted"); b.doc.getMap("meta").set("B-survives", "yes");
  await flushed(b);
  expect([meta(b.doc, "while-revoking"), meta(b.doc, "after-close")]).toEqual([undefined, undefined]);
  readStoredDoc(f.server.db, docName("W1", "same"), (d) => expect([meta(d, "B-survives"), meta(d, "after-close"), meta(d, "while-revoking")]).toEqual(["yes", undefined, undefined]));
});

it("admits internal job peer on loopback only while its stored job runs", async () => {
  const f = await fixture();
  f.db.prepare("INSERT INTO generation_jobs VALUES ('W1','A','job','in_progress','item','same','{}','now','now')").run();
  const grant = mintSyncGrant(f.identity, { workspaceId: "W1", userId: "A", sessionId: null, canvasId: "same", purpose: "job", jobId: "job" }, "google")!;
  const p = await h.synced(f.server.port, "same", { docName: docName("W1", "same"), token: grant.token }, 4000);
  p.doc.getMap("meta").set("job", "working"); await flushed(p);
  f.db.prepare("UPDATE generation_jobs SET status='success' WHERE id='job'").run();
  await until(() => !live(f)?.getConnectionsCount(), "job closed", 5000);
});

it("drains an already admitted update before closing revoked editor while survivor continues", async () => {
  const f = await fixture(), a = await syncedBrowser(f, "A"), b = await syncedBrowser(f, "B");
  let admitted = false, hold = true, release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  f.server.hocuspocus.configuration.extensions.push({ async beforeSync({ context, type }: any) { if (hold && type === 2 && context.grant.userId === "A") { hold = false; admitted = true; await gate; } } });
  try {
    a.doc.getMap("meta").set("admitted-before-revoke", "yes"); await until(() => admitted, "admitted", 4000);
    const began = Date.now();
    f.db.prepare("UPDATE workspace_members SET status='left',updated_at=? WHERE workspace_id='W1' AND user_id='A'").run(began);
    await pause(1250);
    expect(live(f)!.getConnectionsCount()).toBe(2);
    release();
    await until(() => live(f)!.getConnectionsCount() === 1, "A drained", 4000);
    expect(Date.now() - began).toBeLessThan(5000);
    await until(() => meta(b.doc, "admitted-before-revoke") === "yes", "B received", 4000);
    a.doc.getMap("meta").set("after-revoke", "no"); b.doc.getMap("meta").set("survivor", "yes");
    await flushed(b);
    expect(meta(b.doc, "after-revoke")).toBeUndefined();
    a.provider.destroy(); b.provider.destroy(); await f.server.stop();
    readStoredDoc(f.path, docName("W1", "same"), (d) => expect([meta(d, "admitted-before-revoke"), meta(d, "survivor"), meta(d, "after-revoke")]).toEqual(["yes", "yes", undefined]));
  } finally { release(); }
});

function putJob(f: GF, jobId: string, itemId: string) {
  const scope = { workspaceId: "W1", userId: "A" }, t = new Date().toISOString();
  const job: import("@stash/schema").GenJob = { id: jobId, status: "in_progress", mode: "generate", provider: "mock", model: "fixture", prompt: "synthetic", sources: [], credits: 0, itemId, canvasId: "same", nodeId: null, requestedBy: "user", errorCode: null, createdAt: t, updatedAt: t };
  const jobs = new AgentStore(new Store(scope, f.db)); jobs.putJob(job);
  return { job, jobs, scope };
}

async function seedWithMember() {
  const f = await fixture(), { job, jobs, scope } = putJob(f, "g_" + "a".repeat(32), "u_" + "b".repeat(32));
  const grant = mintSyncGrant(f.identity, { ...scope, sessionId: null, canvasId: "same", purpose: "job", jobId: job.id }, "google")!;
  const p = await h.synced(f.server.port, "same", { docName: docName("W1", "same"), token: grant.token }, 4000);
  const id = placeGenerationPlaceholder(p.doc, { itemId: job.itemId, jobId: job.id, name: "Pending", width: 100, height: 100, x: 0, y: 0 }, "server");
  await flushed(p, () => !!itemNode(f, id));
  const member = await syncedBrowser(f, "A");
  await until(() => member.doc.getMap("artboards").has(id), "placeholder seen", 4000);
  return { f, pending: { job, jobs, scope, id, ...p }, member };
}

it.each(["own", "other", "browser", "terminal"] as const)("job placeholder reference: %s", async (kind) => {
  const f = await fixture(), jobId = "g_" + "7".repeat(32), itemId = "u_" + "8".repeat(32);
  putJob(f, jobId, itemId);
  const p = kind === "browser" ? await syncedBrowser(f, "A")
    : await h.synced(f.server.port, "same", { docName: docName("W1", "same"), token: mintSyncGrant(f.identity, { workspaceId: "W1", userId: "A", sessionId: null, canvasId: "same", purpose: "job", jobId }, "google")!.token }, 4000);
  if (kind === "terminal") f.db.prepare("UPDATE generation_jobs SET status='failure' WHERE id=?").run(jobId);
  const id = placeGenerationPlaceholder(p.doc, { itemId: kind === "other" ? "u_" + "9".repeat(32) : itemId, jobId, name: "Fixture", width: 100, height: 100, x: 0, y: 0 }, "server");
  if (kind === "own") { await flushed(p, () => live(f)?.getMap("artboards").has(id) === true); expect(itemNode(f, id)?.itemId).toBe(itemId); }
  else { await until(() => !live(f)?.getConnectionsCount(), "refused", 5000); expect(live(f)?.getMap("artboards").has(id) ?? false).toBe(false); }
  readStoredDoc(f.server.db, docName("W1", "same"), (d) => expect(d.getMap("artboards").has(id)).toBe(kind === "own"));
});

it("member browser edits ordinary nodes and moves, resizes, and deletes an in-flight placeholder", async () => {
  const { f, pending, member } = await seedWithMember(), ordinary = place(member.doc, "private-one", 400, 100);
  await flushed(member, () => !!itemNode(f, ordinary));
  const oldOrd = itemNode(f, ordinary)!, prior = itemNode(f, pending.id)!;
  ops.moveNodes(member.doc, [ordinary], 20, 30, U); await flushed(member, () => itemNode(f, ordinary)?.left === oldOrd.left + 20);
  ops.moveNodes(member.doc, [pending.id], 10, 15, U); await flushed(member, () => itemNode(f, pending.id)?.left === prior.left + 10);
  ops.resizeNode(member.doc, pending.id, 160, 180, U); await flushed(member, () => itemNode(f, pending.id)?.width === 160 && itemNode(f, pending.id)?.height === 180);
  expect(itemNode(f, pending.id)?.itemId).toBe(pending.job.itemId);
  ops.deleteNodes(member.doc, [pending.id], U);
  await flushed(member, () => !itemNode(f, pending.id) && !pending.doc.getMap("artboards").has(pending.id));
  expect([itemNode(f, ordinary)?.itemId, member.provider.isSynced]).toEqual(["private-one", true]);
  readStoredDoc(f.server.db, docName("W1", "same"), (d) => expect([d.getMap("artboards").has(pending.id), d.getMap("artboards").has(ordinary)]).toEqual([false, true]));
});

it.each(["add", "repoint"] as const)("browser cannot %s a reference to an in-flight placeholder's missing item", async (kind) => {
  const { f, pending, member } = await seedWithMember(), ordinary = place(member.doc, "private-one", 400, 100);
  await flushed(member, () => !!itemNode(f, ordinary));
  const changed = kind === "add" ? place(member.doc, pending.job.itemId, 500, 100) : ((member.doc.getMap("artboards").get(ordinary) as Y.Map<unknown>).set("itemId", pending.job.itemId), ordinary);
  await until(() => live(f)!.getConnectionsCount() === 1, "member closed", 4000);
  expect([itemNode(f, pending.id)?.itemId, itemNode(f, ordinary)?.itemId]).toEqual([pending.job.itemId, "private-one"]);
  if (kind === "add") expect(itemNode(f, changed)).toBeUndefined();
  readStoredDoc(f.server.db, docName("W1", "same"), (d) => expect(ops.listItemNodes(d).filter((n) => n.itemId === pending.job.itemId).map((n) => n.id)).toEqual([pending.id]));
});

it("after a stored job succeeds, member and owner browsers pass ordinary reference checks", async () => {
  const { f, pending, member: a } = await seedWithMember(), b = await syncedBrowser(f, "B");
  await until(() => b.doc.getMap("artboards").has(pending.id), "B saw placeholder", 4000);
  const cover = "https://fixture.invalid/generated.png";
  new Store(pending.scope, f.db).putItem(buildUserItem({ kind: "image", title: "Finished", payload: { media: { root: "remote", url: cover }, width: 100, height: 100 } }, { id: pending.job.itemId }));
  pending.jobs.putJob({ ...pending.job, status: "success", updatedAt: new Date().toISOString() });
  completeGeneration(a.doc, pending.job.id, { title: "Finished", cover, width: 100, height: 100 }, "server");
  await flushed(a, () => itemNode(f, pending.id)?.cache.cover === cover);
  expect(itemNode(f, pending.id)?.genJobId).toBeUndefined();
  const first = place(a.doc, pending.job.itemId, 300, 100), second = place(b.doc, pending.job.itemId, 600, 100);
  await flushed(a, () => !b.provider.hasUnsyncedChanges && !!itemNode(f, first) && !!itemNode(f, second));
  expect([a.provider.isSynced, b.provider.isSynced, itemNode(f, first)?.itemId, itemNode(f, second)?.itemId]).toEqual([true, true, pending.job.itemId, pending.job.itemId]);
});

it.each(["end", "restart", "session", "member", "canvas"] as const)("closes a run peer on %s and never re-admits it", async (reason) => {
  const identity = openIdentityStore(":memory:"), db = identity.db; h.track(() => db.close());
  const session = readAuthSession(identity, signInGoogle(identity, "fixture", "fixture@example.test", "fixture@example.test", null)!)!;
  const scope = { workspaceId: "personal", userId: session.userId }, store = new Store(scope, db), runId = "r_" + "a".repeat(32);
  store.registerCanvas("one", "One"); store.registerCanvas("two", "Two");
  startAgentRun(identity, { ...scope, runId, sessionId: session.id, canvasId: "one", tools: ["get_canvas"] }, 300_000);
  const actor = { ...scope, runId, sessionId: session.id, canvasId: "one", purpose: "run" as const, jobId: null };
  expect(mintSyncGrant(identity, { ...actor, canvasId: "two" }, "google")).toBeNull();
  const grant = mintSyncGrant(identity, actor, "google")!, server = await h.start({ identity, mode: "google", canonicalOrigin: origin }), name = docName("personal", "one");
  await h.synced(server.port, "one", { docName: name, token: grant.token }, 4000);
  if (reason === "end") endAgentRun(identity, runId);
  else if (reason === "restart") endAbandonedAgentRuns(identity);
  else if (reason === "session") db.prepare("UPDATE sessions SET revoked_at=? WHERE id=?").run(Date.now(), session.id);
  else if (reason === "member") db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(scope.userId);
  else db.prepare("UPDATE canvases SET deleted_at='fixture' WHERE id='one'").run();
  await until(() => !server.hocuspocus.documents.get(name)?.getConnectionsCount(), "run closed", 5000);
  expect([checkSyncGrant(identity, grant.token, "google"), mintSyncGrant(identity, actor, "google"), db.prepare("SELECT ended_at IS NOT NULL ended FROM agent_runs WHERE id=?").get(runId)?.ended]).toEqual([null, null, 1]);
});
