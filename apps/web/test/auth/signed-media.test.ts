// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { ensurePersonalOwner, getIdentityStore, getStore, saveUpload } from "@stash/data";
import type { StoreScope } from "@stash/schema";
import { proxy } from "@/proxy";
import { GET, HEAD } from "@/app/media/motion/[workspace]/[user]/[expires]/[signature]/[file]/route";
import { GET as storeMedia } from "@/app/media/store/[...path]/route";
import { matchingRoute, routePolicies } from "@/lib/auth/route-policy";
import { readSignedMedia, SIGNED_MEDIA_ROUTE, signedMediaEnd, signedMediaUrl } from "@/lib/auth/signed-media";
import { templateUrl } from "@/lib/telemetry/privacy";
import config from "../../next.config";
import { AUTH_ORIGIN, googleReq, setupGoogleWorkspace } from "./harness";

/** What a browser sends from a sandboxed frame without an origin: no cookie, and a site that is not this one. */
const FRAME = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" }, FONT = { ...FRAME, "sec-fetch-mode": "cors", "sec-fetch-dest": "font", origin: "null" };
const picture = (background: string) => sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toBuffer();
const save = (scope: StoreScope, bytes: Uint8Array) => saveUpload(bytes, getStore(scope)).path;
const fileOf = (path: string) => path.split("/")[1]!;
/** The request as it goes: through proxy.ts, then to the route it was rewritten to. As in Next, the route sees the address the browser asked for. */
async function fetchAs(origin: string, path: string, headers: Record<string, string> = {}, method = "GET"): Promise<Response> {
  const req = new NextRequest(origin + path, { method, headers: { host: new URL(origin).host, ...headers } }), passed = proxy(req), to = passed.headers.get("x-middleware-rewrite");
  if (!to && passed.headers.get("x-middleware-next") !== "1") return passed;
  const kept = new Headers(); for (const name of passed.headers.get("x-middleware-override-headers")?.split(",") ?? []) { const v = passed.headers.get(`x-middleware-request-${name}`); if (v !== null) kept.set(name, v); }
  const inner = new Request(req.url, { method, headers: kept }), url = new URL(to ?? req.url);
  if (matchingRoute(url.pathname) === SIGNED_MEDIA_ROUTE) return (method === "HEAD" ? HEAD : GET)(inner);
  if (url.pathname.startsWith("/media/store/")) return storeMedia(inner, { params: Promise.resolve({ path: url.pathname.split("/").slice(3) }) });
  throw new Error(`no route here for ${url.pathname}`);
}
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("on a private server, without a session", () => {
  let a: ReturnType<typeof setupGoogleWorkspace>, mine: StoreScope, other: StoreScope, bytes: Buffer, path: string, second: string, url: string;
  const load = (at: string, headers: Record<string, string> = FRAME, method = "GET") => fetchAs(AUTH_ORIGIN, at, headers, method);
  beforeEach(async () => {
    a = setupGoogleWorkspace("signed-media"); mine = { workspaceId: "personal", userId: a.ownerId }; other = { workspaceId: "other", userId: a.ownerId };
    bytes = await picture("#ff0000"); path = save(mine, bytes); second = save(mine, await picture("#00ff00")); url = signedMediaUrl(mine, path);
  });
  it("opens the one file it names, for a frame and for a font request", async () => {
    expect(url).toMatch(/^\/w\/personal\/media\/motion\/personal\//);
    for (const headers of [FRAME, FONT, {}] as Record<string, string>[]) {
      const res = await load(url, headers);
      expect([res.status, res.headers.get("content-type"), res.headers.get("access-control-allow-origin"), res.headers.get("access-control-allow-credentials"), res.headers.get("x-content-type-options"), res.headers.get("referrer-policy")]).toEqual([200, "image/png", "*", null, "nosniff", "no-referrer"]);
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    }
    const head = await load(url, FRAME, "HEAD"); expect([head.status, head.headers.get("content-length"), (await head.arrayBuffer()).byteLength]).toEqual([200, String(bytes.length), 0]);
  });
  it("answers byte ranges", async () => {
    const part = await load(url, { ...FRAME, range: "bytes=2-5" });
    expect([part.status, part.headers.get("content-range"), Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(2, 6))]).toEqual([206, `bytes 2-5/${bytes.length}`, true]);
    expect((await load(url, { ...FRAME, range: `bytes=${bytes.length}-` })).status).toBe(416);
  });
  it("refuses another file, workspace, member or end, and a changed or cut signature", async () => {
    const foreign = save(other, bytes), signature = url.split("/").at(-2)!, flipped = (signature[0] === "A" ? "B" : "A") + signature.slice(1);
    const [, , , , , , user, ends] = url.split("/"); expect([user, ends]).toEqual([a.ownerId, String(signedMediaEnd())]);
    for (const bad of [
      url.replace(fileOf(path), fileOf(second)), url.replace(fileOf(path), fileOf(foreign)), url.replaceAll("personal", "other"), url.replace("/motion/personal/", "/motion/other/"), url.replace("/w/personal/", "/w/other/"),
      url.replace(a.ownerId, a.memberId), url.replace(ends!, String(Number(ends) + 1800)), url.replace(signature, flipped), url.replace(signature, signature.slice(1)), url.replace(signature, "A".repeat(43)),
      signedMediaUrl(other, path).replace("/w/other/", "/w/personal/"), `${url}/x`, url.replace(fileOf(path), `..%2F${fileOf(path)}`), url.replace(fileOf(path), `${fileOf(path)}%00`),
    ]) expect([401, 403], bad).toContain((await load(bad)).status);
    // Signed for a workspace that does not have the file: the signature holds, and there is nothing to open.
    expect((await load(signedMediaUrl(other, path))).status).toBe(404);
    expect((await load(signedMediaUrl(other, foreign))).status).toBe(200);
  });
  it("checks the signature before it opens anything", async () => {
    const data = await import("@stash/data"), opened = vi.spyOn(data, "getStore").mockImplementation(() => { throw new Error("opened"); });
    const inner = (at: string) => GET(new Request(AUTH_ORIGIN + at.replace("/w/personal", ""), { headers: { host: new URL(AUTH_ORIGIN).host } }));
    expect((await inner(url.replace(fileOf(path), fileOf(second)))).status).toBe(403); expect(opened).not.toHaveBeenCalled();
  });
  it("ends with its time, and before that when the member leaves", async () => {
    const forMember = signedMediaUrl({ workspaceId: "personal", userId: a.memberId }, path); expect((await load(forMember)).status).toBe(200);
    getIdentityStore().db.prepare("UPDATE workspace_members SET status='left' WHERE user_id=?").run(a.memberId);
    expect([(await load(forMember)).status, (await load(url)).status]).toEqual([403, 200]);
    const ends = signedMediaEnd() * 1000; expect(ends - Date.now()).toBeGreaterThan(29 * 60_000); expect(ends - Date.now()).toBeLessThanOrEqual(60 * 60_000);
    vi.useFakeTimers({ toFake: ["Date"], now: ends - 1 }); expect((await load(url)).status).toBe(200);
    vi.setSystemTime(ends); expect((await load(url)).status).toBe(403);
  });
  it("holds in the route by itself, with the workspace part or without it", async () => {
    const direct = async (at: string) => (await GET(new Request(AUTH_ORIGIN + at, { headers: { host: new URL(AUTH_ORIGIN).host } }))).status;
    expect([await direct(url), await direct(url.replace("/w/personal", "")), await direct(url.replace("/w/personal/", "/w/other/")), await direct(url.replace(fileOf(path), fileOf(second)))]).toEqual([200, 200, 403, 403]);
  });
  it("only reads, takes no query, and needs this server's own address", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await load(url, FRAME, method)).status, method).toBe(403);
    for (const q of ["?w=320", "?still=1", "?x"]) expect((await load(url + q)).status).toBe(403);
    expect((await fetchAs(AUTH_ORIGIN, url, { host: "elsewhere.example" })).status).toBe(403);
  });
  it("opens no other route", async () => {
    const [signature, file, tail] = [url.split("/").at(-2)!, fileOf(path), url.slice("/w/personal/media/motion/".length)];
    for (const at of [`/w/personal/media/store/uploads/${file}`, `/w/personal/media/store/uploads/${file}?signature=${signature}`, `/w/personal/media/store/${tail}`, `/w/personal/media/library/${tail}`, url.replace("/w/personal", ""), `/api${url}`]) expect((await load(at)).status, at).toBe(401);
    for (const [route, verbs] of Object.entries(routePolicies)) {
      if (route === SIGNED_MEDIA_ROUTE || Object.values(verbs).includes("auth")) continue;
      const plain = route.replace(/\[\[?\.\.\.\w+\]?\]/g, tail).replace(/\[\w+\]/g, signature), at = plain.startsWith("/api/") ? `/api/w/personal${plain.slice(4)}` : `/w/personal${plain}`;
      for (const verb of Object.keys(verbs)) {
        // A page sends a stranger to the sign-in page; everything else answers 401.
        const res = proxy(googleReq(at, undefined, verb)), signIn = res.status === 303 && res.headers.get("location") === `${AUTH_ORIGIN}/auth/sign-in`;
        expect(res.status === 401 || signIn, `${verb} ${at}: ${res.status}`).toBe(true); expect(res.headers.get("x-middleware-rewrite")).toBeNull();
      }
    }
  });
  it("gives nothing of the address to logs or telemetry", async () => {
    const said = (["log", "warn", "error", "info"] as const).map((k) => vi.spyOn(console, k).mockImplementation(() => {}));
    vi.spyOn(await import("@stash/data"), "getStore").mockImplementation(() => { throw new Error(url); });
    const res = await load(url); expect([res.status, await res.text()]).toEqual([500, ""]);
    const signature = url.split("/").at(-2)!; expect(JSON.stringify(said.map((s) => s.mock.calls))).not.toContain(signature);
    expect(templateUrl(url, AUTH_ORIGIN)).toBe("/[path]");
    const { ignore } = (config.logging as { incomingRequests: { ignore: RegExp[] } }).incomingRequests;
    for (const at of [url, url.replace("/w/personal", "")]) expect(ignore.some((r) => r.test(at))).toBe(true);
    expect(ignore.some((r) => r.test("/media/store/uploads/x.png"))).toBe(false);
  });
});

describe("on this machine, without sign-in", () => {
  const LOCAL = "http://127.0.0.1:5351";
  it("needs the signature as well, because the frame is a stranger here too", async () => {
    const scope = ensurePersonalOwner(getIdentityStore()), bytes = await picture("#0000ff"), path = save(scope, bytes), url = signedMediaUrl(scope, path);
    expect(url).toMatch(/^\/media\/motion\/personal\//);
    expect((await fetchAs(LOCAL, `/media/store/${path}`, FRAME)).status).toBe(403);
    const res = await fetchAs(LOCAL, url, FRAME); expect(res.status).toBe(200); expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    expect((await fetchAs(LOCAL, url, FONT)).headers.get("access-control-allow-origin")).toBe("*");
    expect((await fetchAs(LOCAL, url.replace(/\/[^/]+(\/[^/]+)$/, `/${"A".repeat(43)}$1`), FRAME)).status).toBe(403);
    expect((await fetchAs(LOCAL, url, { ...FRAME, host: "rebound.example" })).status).toBe(403);
    // A key of the other kind of server signs nothing here.
    vi.stubEnv("STASH_AUTH_MODE", "google"); for (const [k, v] of Object.entries({ STASH_PUBLIC_ORIGIN: AUTH_ORIGIN, STASH_OWNER_EMAIL: "owner@example.test", STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only", STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5541" })) vi.stubEnv(k, v);
    expect(readSignedMedia(url)).toBeNull();
  });
  it("is closed to the address other people reach an open server by", async () => {
    vi.stubEnv("STASH_OPEN_REMOTE_ORIGIN", "https://team-host.example:5692");
    const scope = ensurePersonalOwner(getIdentityStore()), url = signedMediaUrl(scope, save(scope, await picture("#0000ff")));
    expect((await fetchAs("https://team-host.example:5692", url, FRAME)).status).toBe(403);
  });
  it("signs uploads only", () => {
    const scope = ensurePersonalOwner(getIdentityStore());
    for (const path of ["makes/x/a.png", "uploads/../a.png", `uploads/u_${"a".repeat(32)}.svg`]) expect(() => signedMediaUrl(scope, path)).toThrow("only an uploaded file");
  });
});
