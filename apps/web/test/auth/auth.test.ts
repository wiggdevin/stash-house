import {reserveTestPort} from "../../../sync/test/fixture";
// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { getIdentityStore } from "@stash/data";
import { resolveRequestContext, requestStoreScope } from "@/lib/auth/context";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { proxy } from "@/proxy";

const pageRequestHeaders=vi.hoisted(()=>({current:new Headers()}));
vi.mock("next/headers",()=>({headers:async()=>pageRequestHeaders.current}));
const origin = "https://stash.fixture.test";
let issuer:string,lease:Awaited<ReturnType<typeof reserveTestPort>>;
const email = "owner@example.test";
const member = "member@example.test";
const client = "fixture-client";
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256", use: "sig" };
const routes = import.meta.glob("../../src/app/{api/auth,auth}/**/route.ts");
type Route = (req: Request) => Response | Promise<Response>;
async function call(path: string, verb: "GET" | "POST", req: Request) {
  const load = routes["../../src/app" + path + "/route.ts"];
  if (!load) throw new Error("Auth route not implemented: " + path);
  const mod = await load() as Record<string, Route>;
  return mod[verb]!(req);
}
const base = "/api/auth";
const sessionName = "__Host-stash_session";
const sha = (s: string) => createHash("sha256").update(s).digest("base64url");
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
type Fixture = { claims: Record<string, unknown>; challenge: string; alg: string; kid: string; badSignature: boolean };
let fixture: Fixture;
let server: Server;
let exchanges = 0;
let failedPkce = 0;

function request(path: string, { method = "GET", cookie, body, csrf, requestOrigin = origin }: {
  method?: string; cookie?: string; body?: Record<string, unknown>; csrf?: string; requestOrigin?: string;
} = {}) {
  return new NextRequest(origin + path, { method, headers: {
    host: new URL(origin).host, ...(cookie ? { cookie } : {}),
    ...(method === "POST" ? { origin: requestOrigin, "content-type": "application/json" } : {}),
    ...(csrf ? { "x-stash-csrf": csrf } : {}),
  }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
function cookieOf(res: Response, name?: string) {
  const cookie = res.headers.getSetCookie().find(value => !name || value.startsWith(name + "="));
  if (!cookie) throw new Error("Missing expected cookie");
  return cookie.split(";")[0]!;
}
async function start(invite?: string) {
  const path = base + "/google/start";
  const res = await call(path, "GET", request(path + (invite ? "?invite=" + encodeURIComponent(invite) : "")));
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get("location")!);
  expect(location.origin).toBe(issuer);
  expect(location.searchParams.get("code_challenge_method")).toBe("S256");
  expect(location.searchParams.get("response_type")).toBe("code");
  const state = location.searchParams.get("state")!;
  const nonce = location.searchParams.get("nonce")!;
  const challenge = location.searchParams.get("code_challenge")!;
  expect(Boolean(state && nonce && challenge)).toBe(true);
  return { cookie: cookieOf(res), state, nonce, challenge };
}
async function callback(flow: Awaited<ReturnType<typeof start>>, {
  sub = "owner-1", address = email, claims = {}, alg = "RS256", kid = "fixture", badSignature = false,
  state = flow.state, challenge = flow.challenge, previous,
}: { sub?: string; address?: string; claims?: Record<string, unknown>; alg?: string; kid?: string;
  badSignature?: boolean; state?: string | null; challenge?: string; previous?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  fixture = { challenge, alg, kid, badSignature, claims: {
    iss: issuer, aud: client, sub, email: address, email_verified: true,
    iat: now, exp: now + 600, nonce: flow.nonce, ...claims,
  } };
  const path = base + "/google/callback";
  return call(path, "GET", request(path + "?code=fixture-code" + (state === null ? "" : "&state=" + encodeURIComponent(state)), {
    cookie: flow.cookie + (previous ? "; " + previous : ""),
  }));
}
async function login(sub = "owner-1", address = email, invite?: string) {
  const res = await callback(await start(invite), { sub, address });
  expect(res.status).toBe(303);
  return cookieOf(res, sessionName);
}
async function memberships(cookie: string) {
  const path = base + "/memberships";
  const res = await call(path, "GET", request(path, { cookie }));
  expect(res.status).toBe(200);
  return await res.json() as { csrfToken: string; memberships: { workspaceId: string; role: string; name: string }[] };
}
async function post(path: string, cookie: string, body: Record<string, unknown>, csrf?: string, requestOrigin?: string) {
  return call(path, "POST", request(path, { method: "POST", cookie, body, csrf, requestOrigin }));
}
async function invite(owner: string, address = member) {
  const { memberships: [w], csrfToken } = await memberships(owner);
  const res = await post(base + "/invitations", owner, { workspaceId: w!.workspaceId, email: address }, csrfToken);
  expect(res.status).toBe(201);
  const { id, link } = await res.json() as { id: string; link: string };
  const url = new URL(link);
  expect(url.origin).toBe(origin);
  return { id, token: url.searchParams.get("invite")!, path: url.pathname + url.search };
}
async function redeem(cookie: string, token: string) {
  const { csrfToken } = await memberships(cookie);
  return post(base + "/invitations/accept", cookie, { token }, csrfToken);
}
async function denied(res: Response, status: number) {
  expect(res.status).toBe(status);
  expect(res.headers.has("x-middleware-next")).toBe(false);
  expect(res.headers.getSetCookie().some(c => c.startsWith(sessionName + "=") && !c.startsWith(sessionName + "=;"))).toBe(false);
  expect((await res.text()).includes("workspaceId")).toBe(false);
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/jwks") return res.end(JSON.stringify({ keys: [jwk] }));
    if (req.url !== "/token" || req.method !== "POST") { res.statusCode = 404; return res.end("{}"); }
    exchanges++;
    let body = "";
    for await (const chunk of req) body += chunk;
    const params = new URLSearchParams(body);
    if (sha(params.get("code_verifier") ?? "") !== fixture.challenge) {
      failedPkce++; res.statusCode = 400; return res.end("{}");
    }
    const header = encode({ alg: fixture.alg, kid: fixture.kid });
    const payload = encode(fixture.claims);
    const signature = fixture.alg === "none" ? "" : fixture.alg === "HS256" ? encode("fixture") :
      sign("RSA-SHA256", Buffer.from(header + "." + payload), fixture.badSignature ? otherKey : privateKey).toString("base64url");
    return res.end(JSON.stringify({ id_token: header + "." + payload + "." + signature }));
  });
  lease=await reserveTestPort();issuer=`http://127.0.0.1:${lease.port}`;
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(lease.port, "127.0.0.1", resolve); });
},35000); // Allow bounded isolated-port acquisition.
afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); lease?.release(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.unstubAllEnvs();
  const root = resolve(process.cwd(), "../../.tmp/data-slice1");
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, "auth-"));
  for (const [key, value] of Object.entries({
    STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"),
    STASH_WEB_PORT:"5540", STASH_SYNC_URL:"ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin, STASH_GOOGLE_CLIENT_ID: client,
    STASH_GOOGLE_CLIENT_SECRET: "fixture-only", STASH_OWNER_EMAIL: email, STASH_GOOGLE_ISSUER: issuer,
    STASH_GOOGLE_AUTHORIZE_URL: issuer + "/authorize", STASH_GOOGLE_TOKEN_URL: issuer + "/token", STASH_GOOGLE_JWKS_URL: issuer + "/jwks",
  })) vi.stubEnv(key, value);
});

const nowSeconds = Math.floor(Date.now() / 1000);

describe("identity and membership", () => {
  it("maps an authenticated actor with only another workspace to 403 through guarded routes and pages",async()=>{
    const owner=await login(), invitation=await invite(owner);
    const actor=await login("outside-personal",member,invitation.token);
    expect((await redeem(actor,invitation.token)).status).toBe(200);
    const db=getIdentityStore().db;
    const ownerId=db.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id as string;
    db.prepare("INSERT INTO workspaces VALUES ('other','Other',0)").run();
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other',?,'owner',0,0)").run(ownerId);
    db.prepare("UPDATE workspace_members SET workspace_id='other' WHERE workspace_id='personal' AND role='member'").run();
    const req=request("/api/items",{cookie:actor});
    expect(resolveRequestContext(req).ok).toBe(false);
    const {guarded}=await import("@/library/server/http");
    const handler=guarded((r:Request)=>{requestStoreScope(r);return Response.json({ok:true});});
    expect.soft((await handler(req)).status).toBe(403);
    pageRequestHeaders.current=new Headers(req.headers);
    vi.stubEnv("__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS","1");
    const {default:Page}=await import("@/app/(library)/(browse)/search/page");
    await expect(Page({searchParams:Promise.resolve({})})).rejects.toMatchObject({digest:"NEXT_HTTP_ERROR_FALLBACK;403"});
  });
  it("maps an open-mode foreign Host to 403 in guarded handlers and RSC pages",async()=>{
    vi.stubEnv("STASH_AUTH_MODE","open");vi.stubEnv("STASH_PUBLIC_ORIGIN",undefined);
    const req=request("/api/items");
    const {guarded}=await import("@/library/server/http");
    const handler=guarded((r:Request)=>{requestStoreScope(r);return Response.json({ok:true});});
    expect.soft((await handler(req)).status).toBe(403);
    pageRequestHeaders.current=new Headers(req.headers);
    vi.stubEnv("__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS","1");
    const {default:Page}=await import("@/app/(library)/(browse)/search/page");
    await expect(Page({searchParams:Promise.resolve({})})).rejects.toMatchObject({digest:"NEXT_HTTP_ERROR_FALLBACK;403"});
  });
  it("returns an explicit personal scope in open mode and binds Google to the same owner", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "open");
    vi.stubEnv("STASH_PUBLIC_ORIGIN", undefined);
    const local = new NextRequest("http://127.0.0.1:5540/", { headers: { host: "127.0.0.1:5540" } });
    expect(() => requestStoreScope(request("/"))).toThrow(/forbidden/);
    const open = requestStoreScope(local);
    expect(requestStoreScope(local)).toEqual(open);
    expect(open.workspaceId).toBe("personal");

    vi.stubEnv("STASH_AUTH_MODE", "google");
    vi.stubEnv("STASH_PUBLIC_ORIGIN", origin);
    expect(() => requestStoreScope(request("/api/items"))).toThrow(/authentication required/);
    const owner = await login();
    const scoped = (cookie: string) => {
      const req = request("/api/items", {cookie});
      req.headers.set("x-stash-workspace","personal");
      return req;
    };
    expect(requestStoreScope(scoped(owner))).toEqual(open);
    const invitation = await invite(owner);
    const pending = await login("scope-member", member, invitation.token);
    expect(() => requestStoreScope(scoped(pending))).toThrow(/forbidden/);
    expect((await redeem(pending, invitation.token)).status).toBe(200);
    const scope = requestStoreScope(scoped(pending));
    expect(scope.workspaceId).toBe("personal");
    expect(scope.userId).not.toBe(open.userId);
    expect(getIdentityStore().db.prepare("SELECT count(*) AS n FROM workspace_members WHERE role='owner'").get()!.n).toBe(1);
  });
  it("denies anonymous public-host page and API despite a loopback upstream", async () => {
    for (const path of ["/", "/api/items", "/media/library/private"]) {
      await denied(proxy(request(path)), path === "/" ? 303 : 401);
    }
  });
  it("denies an anonymous loopback Host in google mode", async () => {
    await denied(proxy(new NextRequest("http://127.0.0.1:5540/api/items", { headers: { host: "127.0.0.1:5540" } })), 403);
  });
  it.each(["wrong", null])("denies %s state before token exchange", async state => {
    const flow = await start(); const before = exchanges;
    await denied(await callback(flow, { state }), 400);
    expect(exchanges).toBe(before);
  });
  it("denies a verifier rejected by the fake issuer", async () => {
    const before = failedPkce;
    await denied(await callback(await start(), { challenge: sha("different-verifier") }), 401);
    expect(failedPkce).toBe(before + 1);
  });
  it.each([
    ["nonce", { nonce: "different" }],
    ["issuer", { iss: "https://other.fixture.test" }],
    ["audience", { aud: "other-client" }],
    // iat stays below exp in both, so only the exp and the future-iat checks can refuse them.
    ["expiry", { iat: nowSeconds - 120, exp: nowSeconds - 10 }],
    ["future iat", { iat: nowSeconds + 300, exp: nowSeconds + 900 }],
    ["unverified email", { email_verified: false }],
  ] as const)("denies invalid %s", async (_name, claims) => {
    await denied(await callback(await start(), { claims }), 401);
  });
  it.each([
    { alg: "none" }, { alg: "HS256" }, { kid: "unknown" }, { badSignature: true },
  ])("denies invalid JWT header or signature %j", async options => {
    await denied(await callback(await start(), options), 401);
  });
  it("does not let an uninvited first visitor become owner; binds configured owner subject once", async () => {
    await denied(await callback(await start(), { sub: "other", address: member }), 403);
    const owner = await login();
    expect((await memberships(owner)).memberships.map(w => w.role)).toEqual(["owner"]);
    await denied(await callback(await start(), { sub: "other-owner-subject" }), 403);
    const same = await login();
    expect((await memberships(same)).memberships.map(w => w.role)).toEqual(["owner"]);
    expect(proxy(request("/api/w/personal/items", { cookie: same })).headers.get("x-middleware-rewrite")).toContain("/api/items");
  });
  it("invited actor gets a pending session but no data; GET is inert and POST admits only that actor", async () => {
    const owner = await login(); const invitation = await invite(owner);
    const pending = await login("member-1", member, invitation.token);
    expect((await memberships(pending)).memberships).toEqual([]);
    for (const path of ["/", "/api/items"]) await denied(proxy(request(path, { cookie: pending })), 403);
    const anonymous = await call("/auth/accept", "GET", request(invitation.path));
    expect(anonymous.headers.get("referrer-policy")).toBe("no-referrer");
    const accept = await call("/auth/accept", "GET", request(invitation.path, { cookie: pending }));
    expect(accept.status).toBe(200);
    expect(accept.headers.get("referrer-policy")).toBe("strict-origin");
    expect((await accept.text()).includes("Personal")).toBe(false);
    expect((await memberships(pending)).memberships).toEqual([]);
    const csrf = (await memberships(pending)).csrfToken;
    const formResult = await call(base + "/invitations/accept", "POST", new Request(origin + base + "/invitations/accept", {
      method: "POST", headers: { host: new URL(origin).host, origin, cookie: pending },
      body: new URLSearchParams({ token: invitation.token, csrf }),
    }));
    expect(formResult.status).toBe(303);
    expect((await memberships(pending)).memberships.map(w => w.role)).toEqual(["member"]);
    expect((await memberships(owner)).memberships.map(w => w.role)).toEqual(["owner"]);
    const context = resolveRequestContext(request("/w/personal", { cookie: pending }));
    expect(context.ok && context.context.role === "member" && context.context.credentialKind === "session" &&
      context.context.workspaceId === "personal" && Boolean(context.context.userId && context.context.sessionId)).toBe(true);
    const db = getIdentityStore().db;
    const ownerId = db.prepare("SELECT user_id FROM workspace_members WHERE role='owner'").get()!.user_id as string;
    db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES ('other-fixture', 'Owner-only fixture', ?)").run(Date.now());
    db.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,joined_at,updated_at) VALUES ('other-fixture',?,'owner',?,?)").run(ownerId, Date.now(), Date.now());
    const after = await call("/auth/accept", "GET", request(invitation.path, { cookie: pending }));
    const page = await after.text();
    expect(page.includes("Personal</a> — member")).toBe(true);
    expect(page.includes("Owner-only fixture")).toBe(false);
    expect(proxy(request("/api/w/personal/items", { cookie: pending })).headers.get("x-middleware-rewrite")).toContain("/api/items");
    const memberAccount = await memberships(pending);
    await denied(await post(base + "/invitations", pending, { workspaceId: "personal", email: "other@example.test" }, memberAccount.csrfToken), 403);
    await denied(proxy(request("/w/not-a-member", { cookie: pending })), 403);
  });
  it("consumes an invitation once across competing requests", async () => {
    const owner = await login(); const invitation = await invite(owner);
    const a = await login("member-1", member);
    await denied(await callback(await start(), { sub: "member-2", address: member }), 403);
    const b = await login("member-1", member);
    const results = await Promise.all([redeem(a, invitation.token), redeem(b, invitation.token)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 403]);
    expect((await memberships(a)).memberships.length).toBe(1);
    expect((await memberships(b)).memberships.length).toBe(1);
  });
  it("denies redemption using a different verified email", async () => {
    const owner = await login(); const invitation = await invite(owner);
    await denied(await redeem(owner, invitation.token), 403);
    // Bound to member-1, whose verified email then changes: only the email condition can refuse.
    await login("member-1", member);
    await invite(owner, "other@example.test");
    const changed = await login("member-1", "other@example.test");
    await denied(await redeem(changed, invitation.token), 403);
    expect((await memberships(changed)).memberships.length).toBe(0);
  });
  it("denies expired and revoked invitations", async () => {
    const owner = await login(); const expired = await invite(owner);
    const pending = await login("member-1", member);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 49 * 3600_000);
    try {
      // Renew owner's session; pending remains ineligible after invitation expiry.
      const fresh = await login();
      await denied(await callback(await start(), { sub: "member-1", address: member }), 403);
      await invite(fresh);
      const freshPending = await login("member-1", member);
      await denied(await redeem(freshPending, expired.token), 403);
    } finally { vi.restoreAllMocks(); }
    const revoked = await invite(owner);
    // Sign in again so the invitation binds; then only the revoke can refuse it.
    const bound = await login("member-1", member);
    expect(getIdentityStore().db.prepare("SELECT bound_user_id FROM invitations WHERE id = ?").get(revoked.id)!.bound_user_id).toBeTruthy();
    const { csrfToken } = await memberships(owner);
    expect((await post(base + "/invitations/revoke", owner, { id: revoked.id }, csrfToken)).status).toBe(200);
    await denied(await redeem(bound, revoked.token), 403);
    await denied(await redeem(pending, revoked.token), 403);
  });
  it("requires CSRF and refuses last-owner leave", async () => {
    const owner = await login(); const { csrfToken, memberships: [w] } = await memberships(owner);
    const invitation = await invite(owner); const pending = await login("member-1", member);
    await denied(await post(base + "/invitations/accept", pending, { token: invitation.token }), 403);
    await denied(await post(base + "/logout", owner, {}, csrfToken, "https://foreign.fixture.test"), 403);
    await denied(await post(base + "/memberships/leave", owner, { workspaceId: w!.workspaceId }, csrfToken), 403);
    expect((await memberships(owner)).memberships.length).toBe(1);
    await denied(proxy(request("/api/items", { method: "POST", cookie: owner, requestOrigin: "https://foreign.fixture.test" })), 403);
  });
  it("sets host-only secure session cookie, rotates old session and revokes on logout", async () => {
    const initial = await callback(await start());
    const attributes = initial.headers.getSetCookie().find(c => c.startsWith(sessionName + "="))!;
    for (const attr of ["Secure", "HttpOnly", "SameSite=Lax", "Path=/"]) expect(attributes.toLowerCase().includes(attr.toLowerCase())).toBe(true);
    expect(attributes.toLowerCase().includes("domain=")).toBe(false);
    const old = cookieOf(initial, sessionName);
    const rotated = await callback(await start(), { previous: old });
    const current = cookieOf(rotated, sessionName);
    expect(current === old).toBe(false);
    await denied(proxy(request("/api/items", { cookie: old })), 401);
    const { csrfToken } = await memberships(current);
    expect((await post(base + "/logout", current, {}, csrfToken)).status).toBe(200);
    await denied(proxy(request("/api/items", { cookie: current })), 401);
  });
  it("enforces idle one-hour expiry and absolute twelve-hour expiry despite activity", async () => {
    const old = await login(); const live = await login();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      for (let minutes = 50; minutes < 720; minutes += 50) {
        clock.mockReturnValue(now + minutes * 60_000);
        expect(proxy(request("/api/w/personal/items", { cookie: live })).headers.get("x-middleware-rewrite")).toContain("/api/items");
      }
      await denied(proxy(request("/api/items", { cookie: old })), 401);
      clock.mockReturnValue(now + 721 * 60_000);
      await denied(proxy(request("/api/items", { cookie: live })), 401);
    } finally { clock.mockRestore(); }
  });
  it("persists only digests and migrates without changing the kit membership table", async () => {
    const owner = await login(); const invitation = await invite(owner);
    const db = getIdentityStore().db;
    const sessionHash = db.prepare("SELECT secret_hash FROM sessions").get()!.secret_hash;
    const inviteHash = db.prepare("SELECT token_hash FROM invitations WHERE id = ?").get(invitation.id)!.token_hash;
    expect(sessionHash === createHash("sha256").update(owner.slice(sessionName.length + 1)).digest("hex")).toBe(true);
    expect(inviteHash === createHash("sha256").update(invitation.token).digest("hex")).toBe(true);
    expect(db.prepare("PRAGMA table_info(memberships)").all().map(row => row.name)).toEqual(["workspace_id","created_by","kit_id","item_id","part","role","ord"]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
  it("startup config refuses unset mode and public open mode", async () => {
    vi.stubEnv("STASH_AUTH_MODE", undefined);
    vi.resetModules();
    await expect(import("../../next.config")).rejects.toThrow(/STASH_AUTH_MODE/);
    vi.stubEnv("STASH_AUTH_MODE", "open");
    vi.resetModules();
    await expect(import("../../next.config")).rejects.toThrow(/STASH_PUBLIC_ORIGIN/);
  });
  it.each([undefined, "Google", "google ", "off"])("refuses every request when the mode is %j at request time", mode => {
    vi.stubEnv("STASH_AUTH_MODE", mode);
    expect(() => proxy(request("/"))).toThrow(/STASH_AUTH_MODE/);
    expect(() => proxy(request("/api/items"))).toThrow(/STASH_AUTH_MODE/);
  });
  it.each(["Google", "off"])("startup config refuses mistyped mode %j", async mode => {
    vi.stubEnv("STASH_AUTH_MODE", mode);
    vi.resetModules();
    await expect(import("../../next.config")).rejects.toThrow(/STASH_AUTH_MODE/);
  });
});
