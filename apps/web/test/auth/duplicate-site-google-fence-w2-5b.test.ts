// @vitest-environment node
/**
 * W2-5b: in Google mode the duplicate route answers 403 to the owner before any data lookup, like the other site
 * write routes (setup as in s3b1-google-fence.test.ts).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getIdentityStore, readAuthSession, signInGoogle } from "@stash/data";
import { routePolicies } from "@/lib/auth/route-policy";
import * as duplicate from "@/app/api/makes/[makeId]/site/duplicate/route";
import * as makeRoute from "@/app/api/makes/[makeId]/route";

const origin = "https://w25b.fixture.test";
const ownerEmail = "owner@example.test";
const MAKE = `m_${"d".repeat(32)}`;
let owner: string;
function req(path: string, body?: unknown) {
  return new NextRequest(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: new URL(origin).host, cookie: "__Host-stash_session=" + owner, "x-stash-workspace": "personal", ...(body === undefined ? {} : { origin, "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const ctx = { params: Promise.resolve({ makeId: MAKE }) };

beforeEach(() => {
  const parent = resolve("../../.tmp/data-w25b-google");
  mkdirSync(parent, { recursive: true });
  const dir = mkdtempSync(join(parent, "fence-"));
  mkdirSync(join(dir, "library"));
  writeFileSync(join(dir, "library", "library.json"), JSON.stringify({ version: 1, generated: "2026-12-09", boards: [], items: [] }));
  for (const [key, value] of Object.entries({
    STASH_DATA_HOME: join(dir, "library"), STASH_DB: join(dir, "stash.db"), STASH_CANVAS_DB: join(dir, "canvas.db"), STASH_STORE_MEDIA: join(dir, "store"),
    STASH_WEB_PORT: "5540", STASH_SYNC_URL: "ws://127.0.0.1:5541", NEXT_PUBLIC_STASH_SYNC_URL: "ws://127.0.0.1:5541", STASH_AUTH_MODE: "google", STASH_PUBLIC_ORIGIN: origin,
    STASH_OWNER_EMAIL: ownerEmail, STASH_GOOGLE_CLIENT_ID: "fixture", STASH_GOOGLE_CLIENT_SECRET: "fixture-only",
  })) vi.stubEnv(key, value);
  owner = signInGoogle(getIdentityStore(), "fixture-owner", ownerEmail, ownerEmail, null)!;
  expect(readAuthSession(getIdentityStore(), owner)).toBeTruthy();
});
afterEach(() => vi.unstubAllEnvs());

it("the duplicate route is fenced in Google mode: 403 before any data lookup", async () => {
  expect(routePolicies["/api/makes/[makeId]/site/duplicate"]?.POST).toBe("fenced-6");
  expect((await duplicate.POST(req(`/api/makes/${MAKE}/site/duplicate`, {}), ctx)).status).toBe(403);
  // Control: the same owner reaches the data lookup on a shared route (404, no such make).
  expect((await makeRoute.GET(req(`/api/makes/${MAKE}`), ctx)).status).toBe(404);
});
