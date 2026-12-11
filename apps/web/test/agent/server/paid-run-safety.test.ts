// @vitest-environment node
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { fixtureScope } from "../../fixture-store";
import { tempStore } from "./helpers";

// Exercise the paid branch with the mock implementation only.
vi.mock("@/agent-server/providers", async (original) => ({
  ...await original<typeof import("@/agent-server/providers")>(),
  getProvider: () => mockProvider,
}));

const dir = tempStore("paid-run-safety");
const { buildUserItem, getIdentityStore, getStore, saveUpload, workspaceMediaPath } = await import("@stash/data");
const { estimateForRequest, startJob, approvalStatus } = await import("@/agent-server/jobs");
const { agentStore, settleJobs } = await import("@/agent-server/state");
const { mockProvider, solidPng } = await import("@/agent-server/providers/mock");
const { runBody } = await import("@/agent-ui/run-body");
const opts = { requestedBy: "user" };

afterEach(async () => {
  await settleJobs();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("audit 2: a frameless paid start requires an actor-bound approval and stores only one job per key", async () => {
  vi.stubEnv("STASH_GEN_PROVIDER", "kie");
  vi.stubEnv("STASH_GEN_PAID_RUN", "1");
  const scope = fixtureScope();
  const req = { mode: "generate" as const, prompt: "a paid confirmation", sources: [] };
  const approval = await estimateForRequest(scope, req);
  const body = runBody(req, approval)!;
  const { key, ...unkeyed } = body.approved;
  const submit = vi.spyOn(mockProvider, "submit");
  await expect(startJob(scope, { ...body, approved: unkeyed }, opts)).rejects.toMatchObject({ code: "estimate_changed" });
  const other = { ...scope, userId: "another-actor" };
  const db = getIdentityStore().db;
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
});

it("keeps an approval discoverable while its start awaits pricing and newer estimates fill the book", async () => {
  const scope = fixtureScope();
  const req = { mode: "generate" as const, prompt: "waiting for a price", sources: [] };
  const estimate = await estimateForRequest(scope, req);
  let releasePrice!: (value: { credits: number }) => void;
  const price = new Promise<{ credits: number }>((resolve) => { releasePrice = resolve; });
  vi.spyOn(mockProvider, "estimate").mockImplementationOnce(() => price);

  const start = startJob(scope, runBody(req, estimate)!, opts);
  let status!: ReturnType<typeof approvalStatus>;
  try {
    for (let i = 0; i < 500; i++) await estimateForRequest(scope, req);
    status = approvalStatus(scope, estimate.approvalKey!);
  } finally {
    releasePrice({ credits: estimate.credits });
    await start;
  }
  const job = await start;
  expect(await status).toMatchObject({ status: "job", job: { id: job.id } });
});

it.each(["media ref", "media bytes", "rights"])("audit 4: Run requires a new confirmation when source %s changes", async (change) => {
  const scope = fixtureScope();
  const store = getStore(scope);
  const media = saveUpload(solidPng(256, 256, [1, 2, 3]), store);
  const item = buildUserItem({ kind: "image", title: "Reference", owned: true, payload: { media: { root: "store", path: media.path }, width: 256, height: 256 } });
  if (item.kind !== "image") throw new Error("expected an image");
  store.putItem(item);
  const req = { mode: "remix" as const, prompt: "make it blue", sources: [{ itemId: item.id }] };
  const estimate = await estimateForRequest(scope, req);
  const body = runBody(req, estimate)!;
  const submit = vi.spyOn(mockProvider, "submit");
  if (change === "media ref") {
    const replacement = saveUpload(solidPng(257, 256, [1, 2, 3]), store);
    store.putItem({ ...item, payload: { ...item.payload, media: { root: "store", path: replacement.path } } });
  } else if (change === "media bytes") {
    writeFileSync(workspaceMediaPath(scope, media.path), solidPng(256, 256, [4, 5, 6]));
  } else {
    store.putItem({ ...item, rights: { ...item.rights, commercialUse: false } });
  }
  await expect(startJob(scope, body, opts)).rejects.toMatchObject({ code: "estimate_changed" });
  expect(await approvalStatus(scope, estimate.approvalKey!)).toEqual({ status: "unused" });
  expect(submit).not.toHaveBeenCalled();
});

it("audit 2 migration guard: a keyed Run on the old schema returns a typed refusal before pricing", async () => {
  const scope = fixtureScope();
  const req = { mode: "generate" as const, prompt: "unmigrated database", sources: [] };
  const body = runBody(req, await estimateForRequest(scope, req))!;
  const db = getIdentityStore().db;
  const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='generation_jobs_approval'").get()?.sql);
  db.exec("DROP INDEX generation_jobs_approval");
  const price = vi.spyOn(mockProvider, "estimate");
  const submit = vi.spyOn(mockProvider, "submit");
  try {
    await expect(startJob(scope, body, opts)).rejects.toMatchObject({
      status: 503, code: "internal", message: expect.stringContaining("--phase generation-approval"),
    });
    expect(price).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  } finally {
    db.exec(ddl);
  }
});

it("audit 4: submission sends the approved bytes even if the original file changes after acceptance", async () => {
  const scope = fixtureScope();
  const store = getStore(scope);
  const original = solidPng(256, 256, [1, 2, 3]);
  const media = saveUpload(original, store);
  const item = buildUserItem({ kind: "image", title: "Reference", owned: true, payload: { media: { root: "store", path: media.path }, width: 256, height: 256 } });
  store.putItem(item);
  const req = { mode: "remix" as const, prompt: "make it blue", sources: [{ itemId: item.id }] };
  const approval = await estimateForRequest(scope, req);
  const realSubmit = mockProvider.submit.bind(mockProvider);
  const received: Buffer[] = [];
  vi.spyOn(mockProvider, "submit").mockImplementation(async (input) => {
    writeFileSync(workspaceMediaPath(scope, media.path), solidPng(256, 256, [4, 5, 6]));
    received.push(readFileSync(input.sourceFiles[0]!));
    return realSubmit(input);
  });
  const job = await startJob(scope, runBody(req, approval)!, opts);
  await settleJobs();
  expect(agentStore(scope).getJob(job.id)?.status).toBe("success");
  expect(received).toEqual([original]);
});
