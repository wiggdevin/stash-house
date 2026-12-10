// @vitest-environment node
/**
 * S3b-1 decision 15: in Google mode no S3b-1 tool, route or control is reachable. The agent's tool list and its system
 * rules carry no site tool and no decision 13 rule; the three site write routes S3b-1 changed answer 403 to the owner
 * before any data lookup, with the S3b-1 bodies (expectRev, a section replace, a text edit).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getIdentityStore, readAuthSession, signInGoogle } from "@stash/data";
import type { ChatRequest } from "@stash/schema";
import { allowedTools, systemRules } from "@/agent-server/runner";
import { routePolicies } from "@/lib/auth/route-policy";
import * as build from "@/app/api/makes/[makeId]/site/build/route";
import * as edit from "@/app/api/makes/[makeId]/site/edit/route";
import * as section from "@/app/api/makes/[makeId]/site/section/route";
import * as makeRoute from "@/app/api/makes/[makeId]/route";

const origin = "https://s3b1.fixture.test";
const ownerEmail = "owner@example.test";
const MAKE = `m_${"d".repeat(32)}`;
const SITE_TOOLS = ["build_site", "edit_site", "rebuild_site_section"] as const;
let owner: string;
const chat = { scope: { type: "canvas", canvasId: "fixture" }, context: { surface: "canvas", itemIds: [], selectedNodeIds: [] }, message: "change the hero" } as ChatRequest;

function req(path: string, body?: unknown) {
  return new NextRequest(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: new URL(origin).host, cookie: "__Host-stash_session=" + owner, "x-stash-workspace": "personal", ...(body === undefined ? {} : { origin, "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const ctx = { params: Promise.resolve({ makeId: MAKE }) };

beforeEach(() => {
  const parent = resolve("../../.tmp/data-s3b1-google");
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

describe("S3b-1 decision 15: Google mode fence", () => {
  it("the tool list has no site tool and the system rules carry neither a site tool nor the decision 13 rule", () => {
    const tools = allowedTools(chat);
    for (const t of SITE_TOOLS) expect(tools.has(t)).toBe(false);
    const rules = systemRules(chat, false);
    for (const t of SITE_TOOLS) expect(rules).not.toContain(t);
    expect(rules).not.toMatch(/targeted changes/);
  });

  it("build (with expectRev), section replace and text edit answer 403 to the owner, before any data lookup", async () => {
    for (const p of ["/api/makes/[makeId]/site/build", "/api/makes/[makeId]/site/section", "/api/makes/[makeId]/site/edit"]) expect(routePolicies[p]!.POST).toBe("fenced-6");
    const answers = [
      await build.POST(req(`/api/makes/${MAKE}/site/build`, { source: "spec", spec: { title: "x", lang: "en", palette: [], fontItemIds: [], pages: [] }, expectRev: 1 }), ctx),
      await section.POST(req(`/api/makes/${MAKE}/site/section`, { rev: 1, key: "hero", html: "<p>x</p>" }), ctx),
      await edit.POST(req(`/api/makes/${MAKE}/site/edit`, { rev: 1, edits: [{ op: "text", page: "index", stashId: "s1", text: "x" }] }), ctx),
    ];
    // A data lookup would have answered 404 (no such make); the fence answers first.
    expect(answers.map((r) => r.status)).toEqual([403, 403, 403]);
    // Control: the same owner session passes a shared route and reaches the data lookup there (404, not 403).
    expect((await makeRoute.GET(req(`/api/makes/${MAKE}`), ctx)).status).toBe(404);
  });
});

it("2a-9: the batch change route is fenced in Google mode", async () => {
  expect(routePolicies["/api/makes/[makeId]/site/change"]?.POST).toBe("fenced-6");
  const { POST } = await import("@/app/api/makes/[makeId]/site/change/route");
  for (const op of [
    {op:"remove_section",key:"hero"},
    {op:"class",page:"index",stashId:"s1",add:["text-6xl"]},
    {op:"palette",colors:["#123456"]},
    {op:"fonts",itemIds:["font_x"]},
    {op:"media",page:"index",stashId:"s1",src:"stash:img_x"},
  ]) {
    const res = await POST(req(`/api/makes/${MAKE}/site/change`, {expectRev:1,ops:[op]}),ctx);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({opIndex:null});
  }
});
