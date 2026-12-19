import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { ensurePersonalOwner, mintSyncGrant, openIdentityStore, Store } from "@stash/data";
import { canvasDocName } from "@stash/doc";
import { admitCanvas, startSyncServer } from "../src/server";
import { createHarness, seedGoogleIdentity } from "./harness";

const origin = "https://fixture.example.test", host = new URL(origin).host, root = "workspace:W1:project:one";
const webOrigin = "https://team-host.example:5692", syncHost = "team-host.example:5693";
const h = createHarness();
afterEach(async () => { vi.unstubAllEnvs(); await h.cleanup(); });

function googleFixture() {
  const f = seedGoogleIdentity(h.track, { users: ["A"], workspaces: ["W1", "W2"], canvases: ["one", "two"] }), token = f.grant("A", "W1", "one")!.token;
  return { ...f, token, invoke: (t = token, name = root, headers: Record<string, string> = { host, origin }) => admitCanvas(f.identity, "google", origin, [], 5541, name, t, new Headers(headers)) };
}
type GF = ReturnType<typeof googleFixture>;

it("valid registered browser authority is admitted", () => { expect(googleFixture().invoke().identity.name).toBe(root); });

const denyCases: [string, (f: GF) => unknown][] = [
  ["empty grant", (f) => f.invoke("")],
  ["malformed grant", (f) => f.invoke("bad")],
  ["unknown grant", (f) => f.invoke("z".repeat(43))],
  ["expired grant", (f) => f.invoke(f.grant("A", "W1", "one", Date.now() - 301_000)!.token)],
  ["revoked grant", (f) => { const t = f.grant("A", "W1", "one")!.token; f.db.prepare("UPDATE sync_grants SET revoked_at=1 WHERE token_hash=?").run(createHash("sha256").update(t).digest("hex")); f.invoke(t); }],
  ["wrong workspace", (f) => f.invoke(f.token, "workspace:W2:project:one")],
  ["wrong canvas", (f) => f.invoke(f.token, "workspace:W1:project:two")],
  ["unregistered subdoc", (f) => f.invoke(f.token, root + ":doc:abcdefgh")],
  ["missing registry root", (f) => f.invoke(f.token, "workspace:W1:project:missing")],
  ["deleted canvas", (f) => { f.db.prepare("UPDATE canvases SET deleted_at='now' WHERE workspace_id='W1' AND id='one'").run(); f.invoke(); }],
  ["legacy name", (f) => f.invoke(f.token, "project:one")],
  ["wrong host", (f) => f.invoke(f.token, root, { host: "wrong.example.test", origin })],
  ["wrong origin", (f) => f.invoke(f.token, root, { host, origin: "https://wrong.example.test" })],
  ["missing origin", (f) => f.invoke(f.token, root, { host })],
  ["idle-expired session", (f) => { f.db.prepare("UPDATE sessions SET last_seen_at=0 WHERE id='session-A'").run(); f.invoke(); }],
  ["absolute-expired session", (f) => { f.db.prepare("UPDATE sessions SET expires_at=0 WHERE id='session-A'").run(); f.invoke(); }],
  ["revoked session", (f) => { f.db.prepare("UPDATE sessions SET revoked_at=1 WHERE id='session-A'").run(); f.invoke(); }],
];
it.each(denyCases)("google admission denies %s", (_, run) => { expect(() => run(googleFixture())).toThrow(/authority refused/); });

function openFixture(purpose: "browser" | "job") {
  const identity = openIdentityStore(":memory:"); h.track(() => identity.db.close());
  const scope = ensurePersonalOwner(identity);
  new Store(scope, identity.db).registerCanvas("one", "One");
  if (purpose === "job") identity.db.prepare("INSERT INTO generation_jobs VALUES (?,?,?,'in_progress','item','one','{}','now','now')").run(scope.workspaceId, scope.userId, "job");
  const token = mintSyncGrant(identity, { ...scope, sessionId: null, canvasId: "one", purpose, jobId: purpose === "job" ? "job" : null }, "open")!.token;
  const name = canvasDocName(scope.workspaceId, "one");
  return { name, admit: (headers: Record<string, string>, origins = ["http://127.0.0.1:5694", webOrigin]) => admitCanvas(identity, "open", undefined, origins, 5695, name, token, new Headers(headers)) };
}

it("remote-open browser and job grants enforce origin, host, and forwarding provenance", () => {
  const { name, admit } = openFixture("browser");
  expect(() => admit({ host: syncHost, origin: webOrigin })).toThrow(/authority refused/);
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", webOrigin); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", syncHost);
  expect([admit({ host: syncHost, origin: webOrigin }).identity.name, admit({ host: "127.0.0.1:5695" }).identity.name]).toEqual([name, name]);
  for (const bad of [{ host: syncHost, origin: "https://foreign.example" }, { host: "foreign.example", origin: webOrigin }, { host: syncHost }, { host: "127.0.0.1:5695", origin: webOrigin }] as Record<string, string>[])
    expect(() => admit(bad)).toThrow(/authority refused/);
  for (const [k, v] of [["x-forwarded-proto", "https"], ["x-forwarded-for", "192.0.2.10"], ["x-forwarded-host", syncHost], ["tailscale-headers-info", "fixture"]] as const)
    expect(() => admit({ host: "127.0.0.1:5695", [k]: v }, [])).toThrow(/authority refused/);
  expect(admit({ host: syncHost, origin: webOrigin, "x-forwarded-proto": "https", "x-forwarded-for": "192.0.2.10", "x-forwarded-host": syncHost }, []).identity.name).toBe(name);

  const job = openFixture("job").admit;
  expect(job({ host: "127.0.0.1:5695" }, ["http://127.0.0.1:5694"]).grant.purpose).toBe("job");
  for (const [hdrs, orgs] of [
    [{ host: "127.0.0.1:5695", "x-forwarded-proto": "https" }, []],
    [{ host: syncHost, origin: webOrigin }, ["http://127.0.0.1:5694"]],
    [{ host: "127.0.0.1:5695", origin: "http://127.0.0.1:5694" }, ["http://127.0.0.1:5694"]],
  ] as [Record<string, string>, string[]][]) expect(() => job(hdrs, orgs)).toThrow(/authority refused/);
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", undefined); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", undefined);
  expect(() => job({ host: "127.0.0.1:5695", "x-forwarded-proto": "https" }, [])).toThrow(/authority refused/);
});

it.each([
  ["google", webOrigin, syncHost], ["open", "http://team-host.example", syncHost], ["open", webOrigin, "127.0.0.1:5695"],
] as const)("sync startup rejects invalid remote configuration (%s)", async (mode, orig, sh) => {
  vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", orig); vi.stubEnv("STASH_OPEN_REMOTE_SYNC_HOST", sh);
  await expect(startSyncServer({ mode, dbPath: process.env.STASH_CANVAS_DB! + "/nonexistent-preview/canvas.db", port: 5695 })).rejects.toThrow(/STASH_OPEN_REMOTE/);
});
