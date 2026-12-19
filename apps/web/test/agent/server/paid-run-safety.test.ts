// @vitest-environment node
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "./helpers";

vi.mock("@/agent-server/providers", async (orig) => ({ ...(await orig<typeof import("@/agent-server/providers")>()), getProvider: () => mockProvider }));

const dir = tempStore("paid-run-safety");
const { buildUserItem, getIdentityStore, getStore, saveUpload, workspaceMediaPath } = await import("@stash/data");
const { approvalStatus, estimateForRequest, startJob } = await import("@/agent-server/jobs");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");
const { runBody } = await import("@/agent-ui/run-body");
const opts = { requestedBy: "user" };

afterEach(async () => { await settleJobs(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("requires actor-bound approvals, enforces UNIQUE key, keeps pending approval discoverable, and checks migration guard", async () => {
  vi.stubEnv("STASH_GEN_PROVIDER", "kie"); vi.stubEnv("STASH_GEN_PAID_RUN", "1");
  const scope = fixtureScope(), req = { mode: "generate" as const, prompt: "a paid confirmation", sources: [] };
  const body = runBody(req, await estimateForRequest(scope, req))!;
  const { key, ...unkeyed } = body.approved;
  const submit = vi.spyOn(mockProvider, "submit");
  await expect(startJob(scope, { ...body, approved: unkeyed }, opts)).rejects.toMatchObject({ code: "estimate_changed" });
  const other = { ...scope, userId: "another-actor" }, db = getIdentityStore().db;
  db.prepare("INSERT INTO users(id,created_at) VALUES (?,0)").run(other.userId);
  db.prepare("INSERT INTO workspace_members VALUES (?,?,'member','active',0,0)").run(other.workspaceId, other.userId);
  expect(await approvalStatus(other, key!)).toEqual({ status: "unknown" });
  await expect(startJob(other, body, opts)).rejects.toMatchObject({ code: "estimate_changed" });
  const [first, concurrent] = await Promise.all([startJob(scope, body, opts), startJob(scope, body, opts)]);
  expect(concurrent.id).toBe(first.id);
  await settleJobs();
  Reflect.deleteProperty(globalThis, Symbol.for("stash.gen-approvals"));
  expect((await startJob(scope, body, opts)).id).toBe(first.id);
  expect(await approvalStatus(scope, key!)).toMatchObject({ status: "job", job: { id: first.id } });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(() => agentStore(scope).putJob({ ...first, id: "g_" + "f".repeat(32) })).toThrow(/UNIQUE/);
  vi.unstubAllEnvs();

  const est2 = await estimateForRequest(scope, { mode: "generate", prompt: "waiting", sources: [] });
  let releasePrice!: (v: { credits: number }) => void;
  vi.spyOn(mockProvider, "estimate").mockImplementationOnce(() => new Promise((r) => { releasePrice = r; }));
  const start2 = startJob(scope, runBody({ mode: "generate", prompt: "waiting", sources: [] }, est2)!, opts);
  let status!: ReturnType<typeof approvalStatus>;
  try { for (let i = 0; i < 500; i++) await estimateForRequest(scope, req); status = approvalStatus(scope, est2.approvalKey!); }
  finally { releasePrice({ credits: est2.credits }); await start2; }
  expect(await status).toMatchObject({ status: "job", job: { id: (await start2).id } });

  const body3 = runBody(req, await estimateForRequest(scope, req))!;
  const ddl = String((db.prepare("SELECT sql FROM sqlite_schema WHERE name='generation_jobs_approval'").get() as { sql: string }).sql);
  db.exec("DROP INDEX generation_jobs_approval");
  const pSpy = vi.spyOn(mockProvider, "estimate"), sSpy = vi.spyOn(mockProvider, "submit");
  try {
    await expect(startJob(scope, body3, opts)).rejects.toMatchObject({ status: 503, code: "internal", message: expect.stringContaining("--phase generation-approval") });
    expect([pSpy.mock.calls.length, sSpy.mock.calls.length]).toEqual([0, 0]);
  } finally { db.exec(ddl); }
});

it.each(["media ref", "media bytes", "rights"])("requires new confirmation when source %s changes", async (change) => {
  const scope = fixtureScope(), store = getStore(scope);
  const media = saveUpload(solidPng(256, 256, [1, 2, 3]), store);
  const item = buildUserItem({ kind: "image", title: "Ref", owned: true, payload: { media: { root: "store", path: media.path }, width: 256, height: 256 } });
  if (item.kind !== "image") throw new Error("expected image");
  store.putItem(item);
  const req = { mode: "remix" as const, prompt: "make it blue", sources: [{ itemId: item.id }] };
  const estimate = await estimateForRequest(scope, req);
  const submit = vi.spyOn(mockProvider, "submit");
  if (change === "media ref") store.putItem({ ...item, payload: { ...item.payload, media: { root: "store", path: saveUpload(solidPng(257, 256, [1, 2, 3]), store).path } } });
  else if (change === "media bytes") writeFileSync(workspaceMediaPath(scope, media.path), solidPng(256, 256, [4, 5, 6]));
  else store.putItem({ ...item, rights: { ...item.rights, commercialUse: false } });
  await expect(startJob(scope, runBody(req, estimate)!, opts)).rejects.toMatchObject({ code: "estimate_changed" });
  expect(await approvalStatus(scope, estimate.approvalKey!)).toEqual({ status: "unused" });
  expect(submit).not.toHaveBeenCalled();
});

it("sends approved source bytes even if original file changes after acceptance", async () => {
  const scope = fixtureScope(), store = getStore(scope), original = solidPng(256, 256, [1, 2, 3]);
  const media = saveUpload(original, store);
  const item = buildUserItem({ kind: "image", title: "Ref", owned: true, payload: { media: { root: "store", path: media.path }, width: 256, height: 256 } });
  store.putItem(item);
  const req = { mode: "remix" as const, prompt: "make it blue", sources: [{ itemId: item.id }] };
  const approval = await estimateForRequest(scope, req), realSubmit = mockProvider.submit.bind(mockProvider), received: Buffer[] = [];
  vi.spyOn(mockProvider, "submit").mockImplementation(async (input) => {
    writeFileSync(workspaceMediaPath(scope, media.path), solidPng(256, 256, [4, 5, 6]));
    received.push(readFileSync(input.sourceFiles[0]!));
    return realSubmit(input);
  });
  const job = await startJob(scope, runBody(req, approval)!, opts);
  await settleJobs();
  expect([agentStore(scope).getJob(job.id)?.status, received]).toEqual(["success", [original]]);
});
