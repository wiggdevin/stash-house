// @vitest-environment node
/**
 * S3b-2b done check 19: Google mode offers neither read_site nor change_site and no rule names them; the site read
 * projection answers 403 to the owner before any data lookup. Open canvas runs offer both; library runs offer neither.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentityStore, readAuthSession, signInGoogle } from "@stash/data";
import type { ChatRequest } from "@stash/schema";
import { allowedTools, systemRules } from "@/agent-server/runner";
import { routePolicies } from "@/lib/auth/route-policy";
import * as site from "@/app/api/makes/[makeId]/site/route";
import * as makeRoute from "@/app/api/makes/[makeId]/route";

const origin = "https://s3b2b.fixture.test";
const ownerEmail = "owner@example.test";
const MAKE = `m_${"d".repeat(32)}`;
const NEW_TOOLS = ["read_site", "change_site"] as const;
let owner: string;
const canvasChat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "remove the quote section" } as ChatRequest;
const libraryChat = { scope: { type: "library" }, context: { surface: "library", itemIds: [], selectedNodeIds: [] }, message: "x" } as unknown as ChatRequest;

const req = (path: string) =>
  new NextRequest(origin + path, { headers: { host: new URL(origin).host, cookie: "__Host-stash_session=" + owner, "x-stash-workspace": "personal" } });
const ctx = { params: Promise.resolve({ makeId: MAKE }) };

describe("S3b-2b done check 19: Google mode fence", () => {
  beforeEach(() => {
    const parent = resolve("../../.tmp/data-s3b2b-google");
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

  it("the tool list has neither tool and no system rule names them or the read-then-change rule", () => {
    const tools = allowedTools(canvasChat);
    for (const t of NEW_TOOLS) expect(tools.has(t)).toBe(false);
    const rules = systemRules(canvasChat, false);
    for (const t of NEW_TOOLS) expect(rules).not.toContain(t);
    expect(rules).not.toMatch(/read again|truncated|siteSelection/);
  });

  it("the read projection answers 403 to the owner before any data lookup; the plain state GET is fenced as before", async () => {
    expect(routePolicies["/api/makes/[makeId]/site"]!.GET).toBe("fenced-6");
    for (const q of ["?view=read", "?view=read&page=index", "?view=read&page=index&section=%40header", "?view=bogus"]) {
      expect((await site.GET(req(`/api/makes/${MAKE}/site${q}`), ctx)).status, q).toBe(403);
    }
    expect((await site.GET(req(`/api/makes/${MAKE}/site`), ctx)).status).toBe(403);
    // Control: the same session reaches the data lookup of a shared route (404, not 403).
    expect((await makeRoute.GET(req(`/api/makes/${MAKE}`), ctx)).status).toBe(404);
  });
});

describe("S3b-2b done check 19: open mode", () => {
  beforeEach(() => vi.stubEnv("STASH_AUTH_MODE", "open"));
  afterEach(() => vi.unstubAllEnvs());

  it("a canvas run offers both tools with the read-then-change rule; a library run offers neither", () => {
    const tools = allowedTools(canvasChat);
    for (const t of NEW_TOOLS) expect(tools.has(t)).toBe(true);
    expect(systemRules(canvasChat, false)).toMatch(/call read_site on its frame first, then one change_site at the rev you read/);
    const lib = allowedTools(libraryChat);
    for (const t of NEW_TOOLS) expect(lib.has(t)).toBe(false);
  });
});
