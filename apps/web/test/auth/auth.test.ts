// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentityStore } from "@stash/data";
import { requestStoreScope, resolveRequestContext } from "@/lib/auth/context";
import { proxy } from "@/proxy";
import { reserveTestPort } from "../../../sync/test/fixture";

const pageHeaders = vi.hoisted(() => ({ current: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => pageHeaders.current }));

const origin = "https://stash.fixture.test", email = "owner@example.test", member = "member@example.test", client = "fixture-client";
const base = "/api/auth", sessionName = "__Host-stash_session";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" };
const routes = import.meta.glob("../../src/app/{api/auth,auth}/**/route.ts");
const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
type Route = (req: Request) => Response | Promise<Response>;
type Fixture = { claims: Record<string, unknown>; challenge: string; alg: string; kid: string; badSignature: boolean };
let issuer: string, lease: Awaited<ReturnType<typeof reserveTestPort>>, server: Server, fixture: Fixture, exchanges = 0, failedPkce = 0;

const call = async (path: string, verb: "GET" | "POST", req: Request) => ((await routes[`../../src/app${path}/route.ts`]!()) as Record<string, Route>)[verb]!(req);
const request = (path: string, { method = "GET", cookie, body, csrf, requestOrigin = origin }: { method?: string; cookie?: string; body?: Record<string, unknown>; csrf?: string; requestOrigin?: string } = {}) =>
  new NextRequest(origin + path, {
    method, headers: { host: new URL(origin).host, ...(cookie ? { cookie } : {}), ...(method === "POST" ? { origin: requestOrigin, "content-type": "application/json" } : {}), ...(csrf ? { "x-stash-csrf": csrf } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
const post = (path: string, cookie: string, body: Record<string, unknown>, csrf?: string, requestOrigin?: string) => call(path, "POST", request(path, { method: "POST", cookie, body, csrf, requestOrigin }));
const cookieOf = (res: Response, name?: string) => { const c = res.headers.getSetCookie().find((v) => !name || v.startsWith(name + "=")); if (!c) throw new Error("Missing expected cookie"); return c.split(";")[0]!; };
async function start(invite?: string) {
  const path = `${base}/google/start`, res = await call(path, "GET", request(path + (invite ? `?invite=${encodeURIComponent(invite)}` : "")));
  expect(res.status).toBe(303);
  const loc = new URL(res.headers.get("location")!);
  expect([loc.origin, loc.searchParams.get("code_challenge_method"), loc.searchParams.get("response_type")]).toEqual([issuer, "S256", "code"]);
  const [state, nonce, challenge] = ["state", "nonce", "code_challenge"].map((k) => loc.searchParams.get(k)!);
  expect(Boolean(state && nonce && challenge)).toBe(true);
  return { cookie: cookieOf(res), state: state!, nonce: nonce!, challenge: challenge! };
}
async function callback(flow: Awaited<ReturnType<typeof start>>, { sub = "owner-1", address = email, claims = {}, alg = "RS256", kid = "fixture", badSignature = false, state = flow.state, challenge = flow.challenge, previous }: { sub?: string; address?: string; claims?: Record<string, unknown>; alg?: string; kid?: string; badSignature?: boolean; state?: string | null; challenge?: string; previous?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  fixture = { challenge, alg, kid, badSignature, claims: { iss: issuer, aud: client, sub, email: address, email_verified: true, iat: now, exp: now + 600, nonce: flow.nonce, ...claims } };
  const path = `${base}/google/callback`;
  return call(path, "GET", request(`${path}?code=fixture-code${state === null ? "" : `&state=${encodeURIComponent(state)}`}`, { cookie: flow.cookie + (previous ? `; ${previous}` : "") }));
}
const login = async (sub = "owner-1", address = email, invite?: string) => { const res = await callback(await start(invite), { sub, address }); expect(res.status).toBe(303); return cookieOf(res, sessionName); };
const memberships = async (cookie: string) => { const res = await call(`${base}/memberships`, "GET", request(`${base}/memberships`, { cookie })); expect(res.status).toBe(200); return (await res.json()) as { csrfToken: string; memberships: { workspaceId: string; role: string; name: string }[] }; };
async function invite(owner: string, address = member) {
  const { memberships: [w], csrfToken } = await memberships(owner);
  const res = await post(`${base}/invitations`, owner, { workspaceId: w!.workspaceId, email: address }, csrfToken);
  expect(res.status).toBe(201);
  const { id, link } = (await res.json()) as { id: string; link: string }, url = new URL(link);
  expect(url.origin).toBe(origin);
  return { id, token: url.searchParams.get("invite")!, path: url.pathname + url.search };
}
const redeem = async (cookie: string, token: string) => post(`${base}/invitations/accept`, cookie, { token }, (await memberships(cookie)).csrfToken);
async function denied(res: Response, status: number) {
  expect([res.status, res.headers.has("x-middleware-next"), res.headers.getSetCookie().some((c) => c.startsWith(`${sessionName}=`) && !c.startsWith(`${sessionName}=;`)), (await res.text()).includes("workspaceId")]).toEqual([status, false, false, false]);
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/jwks") return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url !== "/token" || req.method !== "POST") { res.statusCode = 404; return res.end("{}"); }
    exchanges++;
    let body = "";
    for await (const c of req) body += c;
    if (sha(new URLSearchParams(body).get("code_verifier") ?? "") !== fixture.challenge) { failedPkce++; res.statusCode = 400; return res.end("{}"); }
    const header = encode({ alg: fixture.alg, kid: fixture.kid }), payload = encode(fixture.claims);
    const sig = fixture.alg === "none" ? "" : fixture.alg === "HS256" ? encode("fixture") : sign("RSA-SHA256", Buffer.from(`${header}.${payload}`), fixture.badSignature ? otherKey : privateKey).toString("base64url");
    return res.end(JSON.stringify({ id_token: `${header}.${payload}.${sig}` }));
  });
  lease = await reserveTestPort(); issuer = `http://127.0.0.1:${lease.port}`;
  await new Promise<void>((res, rej) => { server.once("error", rej); server.listen(lease.port, "127.0.0.1", res); });
}, 35_000);
afterAll(async () => { if (server) await new Promise<void>((res) => server.close(() => res())); lease?.release(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.unstubAllEnvs();
  const root = resolve(process.cwd(), "../../.tmp/data-slice1"); mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "auth-"));
  for (const [k, v] of Object.entries({ STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"), STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin, STASH_GOOGLE_CLIENT_ID: client, STASH_GOOGLE_CLIENT_SECRET: "fixture-only", STASH_OWNER_EMAIL: email, STASH_GOOGLE_ISSUER: issuer, STASH_GOOGLE_AUTHORIZE_URL: `${issuer}/authorize`, STASH_GOOGLE_TOKEN_URL: `${issuer}/token`, STASH_GOOGLE_JWKS_URL: `${issuer}/jwks` })) vi.stubEnv(k, v);
});

const nowSeconds = Math.floor(Date.now() / 1000);

describe("identity and membership", () => {
  it("maps foreign workspace or open-mode foreign Host to 403 in guarded handlers and RSC pages", async () => {
    const { guarded } = await import("@/library/server/http"), { default: Page } = await import("@/app/(library)/(browse)/search/page");
    const check403 = async (req: NextRequest) => {
      expect.soft((await guarded((r: Request) => { requestStoreScope(r); return Response.json({ ok: true }); })(req)).status).toBe(403);
      pageHeaders.current = new Headers(req.headers); vi.stubEnv("__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS", "1");
      await expect(Page({ searchParams: Promise.resolve({}) })).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
    };
    const owner = await login(), inv = await invite(owner), actor = await login("outside-personal", member, inv.token);
    expect((await redeem(actor, inv.token)).status).toBe(200);
    const db = getIdentityStore().db, ownerId = db.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id as string;
    db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(ownerId);
    db.prepare("UPDATE workspace_members SET workspace_id='other' WHERE workspace_id='personal' AND role='member'").run();
    const req = request("/api/items", { cookie: actor });
    expect(resolveRequestContext(req).ok).toBe(false);
    await check403(req);
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    await check403(request("/api/items"));
  });

  it("returns personal scope in open mode and binds Google to the same owner", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    const local = new NextRequest("http://127.0.0.1:5540/", { headers: { host: "127.0.0.1:5540" } });
    expect(() => requestStoreScope(request("/"))).toThrow(/forbidden/);
    const open = requestStoreScope(local);
    expect([requestStoreScope(local), open.workspaceId]).toEqual([open, "personal"]);
    vi.stubEnv("STASH_AUTH_MODE", "google"); vi.stubEnv("STASH_PUBLIC_ORIGIN", origin);
    expect(() => requestStoreScope(request("/api/items"))).toThrow(/authentication required/);
    const owner = await login(), scoped = (cookie: string) => { const r = request("/api/items", { cookie }); r.headers.set("x-stash-workspace", "personal"); return r; };
    expect(requestStoreScope(scoped(owner))).toEqual(open);
    const inv = await invite(owner), pending = await login("scope-member", member, inv.token);
    expect(() => requestStoreScope(scoped(pending))).toThrow(/forbidden/);
    expect((await redeem(pending, inv.token)).status).toBe(200);
    const scope = requestStoreScope(scoped(pending));
    expect([scope.workspaceId, scope.userId !== open.userId, getIdentityStore().db.prepare("SELECT count(*) AS n FROM workspace_members WHERE role='owner'").get()!.n]).toEqual(["personal", true, 1]);
  });

  it("denies anonymous, bad state, bad PKCE, and invalid OIDC tokens", async () => {
    for (const [p, s] of [["/", 303], ["/api/items", 401], ["/media/library/private", 401]] as const) await denied(proxy(request(p)), s);
    await denied(proxy(new NextRequest("http://127.0.0.1:5540/api/items", { headers: { host: "127.0.0.1:5540" } })), 403);
    for (const state of ["wrong", null] as const) { const flow = await start(), before = exchanges; await denied(await callback(flow, { state }), 400); expect(exchanges).toBe(before); }
    const pkceBefore = failedPkce;
    await denied(await callback(await start(), { challenge: sha("different-verifier") }), 401);
    expect(failedPkce).toBe(pkceBefore + 1);
    for (const opts of [
      { claims: { nonce: "different" } }, { claims: { iss: "https://other.fixture.test" } }, { claims: { aud: "other-client" } },
      { claims: { iat: nowSeconds - 120, exp: nowSeconds - 10 } }, { claims: { iat: nowSeconds + 300, exp: nowSeconds + 900 } },
      { claims: { email_verified: false } }, { alg: "none" }, { alg: "HS256" }, { kid: "unknown" }, { badSignature: true },
    ]) await denied(await callback(await start(), opts), 401);
  });

  it("binds owner once, handles pending/accept/member scoping, competing/mismatched/expired/revoked invites", async () => {
    await denied(await callback(await start(), { sub: "other", address: member }), 403);
    const owner = await login();
    expect((await memberships(owner)).memberships.map((w) => w.role)).toEqual(["owner"]);
    await denied(await callback(await start(), { sub: "other-owner-subject" }), 403);
    const same = await login();
    expect([(await memberships(same)).memberships.map((w) => w.role), proxy(request("/api/w/personal/items", { cookie: same })).headers.get("x-middleware-rewrite")?.includes("/api/items")]).toEqual([["owner"], true]);

    const inv = await invite(owner), pending = await login("member-1", member, inv.token);
    expect((await memberships(pending)).memberships).toEqual([]);
    for (const p of ["/", "/api/items"]) await denied(proxy(request(p, { cookie: pending })), 403);
    expect((await call("/auth/accept", "GET", request(inv.path))).headers.get("referrer-policy")).toBe("no-referrer");
    const accept = await call("/auth/accept", "GET", request(inv.path, { cookie: pending }));
    expect([accept.status, accept.headers.get("referrer-policy"), (await accept.text()).includes("Personal"), (await memberships(pending)).memberships]).toEqual([200, "strict-origin", false, []]);
    const form = await call(`${base}/invitations/accept`, "POST", new Request(`${origin}${base}/invitations/accept`, { method: "POST", headers: { host: new URL(origin).host, origin, cookie: pending }, body: new URLSearchParams({ token: inv.token, csrf: (await memberships(pending)).csrfToken }) }));
    expect([form.status, (await memberships(pending)).memberships.map((w) => w.role), (await memberships(owner)).memberships.map((w) => w.role)]).toEqual([303, ["member"], ["owner"]]);
    const ctx = resolveRequestContext(request("/w/personal", { cookie: pending }));
    expect(ctx.ok && ctx.context.role === "member" && ctx.context.credentialKind === "session" && ctx.context.workspaceId === "personal" && Boolean(ctx.context.userId && ctx.context.sessionId)).toBe(true);
    const db = getIdentityStore().db, ownerId = db.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id as string;
    db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('other-fixture','Owner-only fixture',?)").run(Date.now());
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other-fixture',?,'owner',?,?)").run(ownerId, Date.now(), Date.now());
    const page = await (await call("/auth/accept", "GET", request(inv.path, { cookie: pending }))).text();
    expect([page.includes("Personal</a> — member"), page.includes("Owner-only fixture"), proxy(request("/api/w/personal/items", { cookie: pending })).headers.get("x-middleware-rewrite")?.includes("/api/items")]).toEqual([true, false, true]);
    await denied(await post(`${base}/invitations`, pending, { workspaceId: "personal", email: "other@example.test" }, (await memberships(pending)).csrfToken), 403);
    await denied(proxy(request("/w/not-a-member", { cookie: pending })), 403);

    const inv2 = await invite(owner, "race@example.test"), a = await login("race-1", "race@example.test");
    await denied(await callback(await start(), { sub: "race-2", address: "race@example.test" }), 403);
    const b = await login("race-1", "race@example.test");
    expect((await Promise.all([redeem(a, inv2.token), redeem(b, inv2.token)])).map((r) => r.status).sort()).toEqual([200, 403]);
    expect([(await memberships(a)).memberships.length, (await memberships(b)).memberships.length]).toEqual([1, 1]);

    const inv3 = await invite(owner, "other@example.test");
    await denied(await redeem(owner, inv3.token), 403);
    await login("m-swap", "other@example.test");
    await invite(owner, "changed@example.test");
    const changed = await login("m-swap", "changed@example.test");
    await denied(await redeem(changed, inv3.token), 403);
    expect((await memberships(changed)).memberships.length).toBe(0);

    const expired = await invite(owner, "exp@example.test"), expPending = await login("m-exp", "exp@example.test"), now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 49 * 3_600_000);
    try {
      const fresh = await login();
      await denied(await callback(await start(), { sub: "m-exp", address: "exp@example.test" }), 403);
      await invite(fresh, "exp@example.test");
      await denied(await redeem(await login("m-exp", "exp@example.test"), expired.token), 403);
    } finally { vi.restoreAllMocks(); }
    const revoked = await invite(owner, "exp@example.test"), bound = await login("m-exp", "exp@example.test");
    expect(db.prepare("SELECT bound_user_id FROM invitations WHERE id = ?").get(revoked.id)!.bound_user_id).toBeTruthy();
    expect((await post(`${base}/invitations/revoke`, owner, { id: revoked.id }, (await memberships(owner)).csrfToken)).status).toBe(200);
    await denied(await redeem(bound, revoked.token), 403);
    await denied(await redeem(expPending, revoked.token), 403);
  });

  it("enforces CSRF, origin, last-owner leave, cookie flags, rotation, digests, logout, expiry, and bad modes", async () => {
    const initial = await callback(await start());
    const attrs = initial.headers.getSetCookie().find((c) => c.startsWith(`${sessionName}=`))!.toLowerCase();
    for (const a of ["secure", "httponly", "samesite=lax", "path=/"]) expect(attrs).toContain(a);
    expect(attrs).not.toContain("domain=");
    const old = cookieOf(initial, sessionName), owner = cookieOf(await callback(await start(), { previous: old }), sessionName);
    expect(owner).not.toBe(old);
    await denied(proxy(request("/api/items", { cookie: old })), 401);

    const { csrfToken, memberships: [w] } = await memberships(owner), inv = await invite(owner), pending = await login("member-1", member);
    await denied(await post(`${base}/invitations/accept`, pending, { token: inv.token }), 403);
    await denied(await post(`${base}/logout`, owner, {}, csrfToken, "https://foreign.fixture.test"), 403);
    await denied(await post(`${base}/memberships/leave`, owner, { workspaceId: w!.workspaceId }, csrfToken), 403);
    expect((await memberships(owner)).memberships.length).toBe(1);
    await denied(proxy(request("/api/items", { method: "POST", cookie: owner, requestOrigin: "https://foreign.fixture.test" })), 403);

    const db = getIdentityStore().db;
    expect([
      db.prepare("SELECT secret_hash FROM sessions WHERE revoked_at IS NULL").get()!.secret_hash,
      db.prepare("SELECT token_hash FROM invitations WHERE id = ?").get(inv.id)!.token_hash,
      db.prepare("PRAGMA table_info(memberships)").all().map((r) => r.name),
      db.prepare("PRAGMA foreign_key_check").all(),
    ]).toEqual([createHash("sha256").update(owner.slice(sessionName.length + 1)).digest("hex"), createHash("sha256").update(inv.token).digest("hex"), ["workspace_id", "created_by", "kit_id", "item_id", "part", "role", "ord"], []]);

    expect((await post(`${base}/logout`, owner, {}, csrfToken)).status).toBe(200);
    await denied(proxy(request("/api/items", { cookie: owner })), 401);

    const idle = await login(), live = await login(), now = Date.now(), clock = vi.spyOn(Date, "now");
    try {
      for (let m = 50; m < 720; m += 50) { clock.mockReturnValue(now + m * 60_000); expect(proxy(request("/api/w/personal/items", { cookie: live })).headers.get("x-middleware-rewrite")).toContain("/api/items"); }
      await denied(proxy(request("/api/items", { cookie: idle })), 401);
      clock.mockReturnValue(now + 721 * 60_000);
      await denied(proxy(request("/api/items", { cookie: live })), 401);
    } finally { clock.mockRestore(); }

    for (const mode of [undefined, "Google", "google ", "off"]) {
      vi.stubEnv("STASH_AUTH_MODE", mode);
      expect(() => proxy(request("/"))).toThrow(/STASH_AUTH_MODE/);
      expect(() => proxy(request("/api/items"))).toThrow(/STASH_AUTH_MODE/);
    }
  });
});

describe("startup next.config validation", () => {
  it.each([[undefined, /STASH_AUTH_MODE/], ["Google", /STASH_AUTH_MODE/], ["off", /STASH_AUTH_MODE/], ["open", /STASH_PUBLIC_ORIGIN/]] as const)("refuses invalid mode %j", async (mode, pat) => {
    vi.stubEnv("STASH_AUTH_MODE", mode); vi.resetModules();
    await expect(import("../../next.config")).rejects.toThrow(pat);
  });
  it.each([[undefined, /NEXT_PUBLIC_STASH_SYNC_URL is required/], ["", /NEXT_PUBLIC_STASH_SYNC_URL is required/], ["ws://stash.fixture.test", /NEXT_PUBLIC_STASH_SYNC_URL must/], ["https://stash.fixture.test", /NEXT_PUBLIC_STASH_SYNC_URL must/], ["not a URL", /NEXT_PUBLIC_STASH_SYNC_URL must/]] as const)("refuses bad sync URL %j", async (url, pat) => {
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", url); vi.resetModules();
    await expect(import("../../next.config")).rejects.toThrow(pat);
  });
  it.each(["wss://stash.fixture.test", "ws://127.0.0.1:5541", "ws://localhost:5541", "ws://[::1]:5541"])("accepts sync URL %s", async (url) => {
    vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", url); vi.resetModules();
    await expect(import("../../next.config")).resolves.toHaveProperty("default");
  });
  it("allows local fallback in open mode", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open"); vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined); vi.stubEnv("NEXT_PUBLIC_STASH_SYNC_URL", undefined); vi.resetModules();
    await expect(import("../../next.config")).resolves.toHaveProperty("default");
  });
});
