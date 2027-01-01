// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { addMakeVersion, buildUserItem, getStore, MakeStore } from "@stash/data";
import { openRunJournal, readRunJournal } from "@/agent-server/recovery/journal";
import { manage, resetBrokerForTests, work, type BrokerConnection } from "@/agent-server/connect/broker";
import { googleCallback, googleStart } from "@/lib/auth/http";
import { FLOW_COOKIE } from "@/lib/auth/context";
import { agentSearch } from "@/library/server/catalog";
import { readSitePlan, writeSitePlan } from "@/maker/site/plan-store";
import { servePreview } from "@/maker/site/preview-serve";
import { contentRev } from "@/maker/site/versions";
import { siteMediaDir, siteRevDir } from "@/maker/site/paths";
import { exportSiteRev, restoreSiteRev } from "@/maker/site/service";
import type { SiteState } from "@stash/schema";
import { fixtureScope } from "./fixture-store";
import { tempStore } from "./agent/server/helpers";

const dir = tempStore("web-audit-reg");
const temps: string[] = [];
const tempDir = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); temps.push(d); return d; };

afterEach(() => {
  resetBrokerForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe("web server audit regressions", () => {
  it("A1-9: companion broker redelivers unapproved awaiting job after lease expires, never after approve", () => {
    const owner = "owner_a19";
    const created = manage(owner, { action: "create", name: "Comp", kind: "companion", scope: { type: "library" } });
    const connection = created.connection!;
    manage(owner, { action: "send", id: connection.id, message: "Do work" });
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now);

    const conn = (globalThis as Record<symbol, Map<string, BrokerConnection>>)[Symbol.for("stash.v2.connection-broker")]!.get(connection.id)!;
    const first = work(conn, { action: "poll" });
    expect(first.job?.message).toBe("Do work");
    // Immediate retry within delivery lease does not redeliver.
    expect(work(conn, { action: "poll" }).job).toBeNull();
    // After 10s delivery lease expires, lost poll response can be recovered.
    spy.mockReturnValue(now + 10_001);
    const redelivered = work(conn, { action: "poll" });
    expect(redelivered.job?.id).toBe(first.job!.id);
    // Once approved (running), job is never redelivered.
    const approved = work(conn, { action: "approve", jobId: first.job!.id });
    expect(approved.token).toBeTruthy();
    spy.mockReturnValue(now + 30_000);
    expect(work(conn, { action: "poll" }).job).toBeNull();
  });

  it("A1-10: RunJournal.keep(false) leaves ended=false for recovery when final reply save failed", () => {
    const jdir = tempDir("stash-journal-a110-");
    const base = {
      runId: "r_11111111111111111111111111111111",
      boot: "22222222222222222222222222222222",
      pid: process.pid,
      start: null,
      startedAt: "2027-01-01T00:00:00.000Z",
      deadlineAt: Date.now() + 60_000,
      workspaceId: "personal",
      userId: "personal",
      scope: "library",
      conversationId: "conv_1",
      userMessageId: "msg_1",
      store: "stash.db",
    };
    const j1 = openRunJournal(jdir, base);
    j1.keep(false);
    expect(readRunJournal(j1.path)?.ended).toBe(false);

    const j2 = openRunJournal(jdir, { ...base, runId: "r_22222222222222222222222222222222" });
    j2.keep(true);
    expect(readRunJournal(j2.path)?.ended).toBe(true);
  });

  it("A2-11: Google callback with mismatched state preserves the newer flow cookie", async () => {
    vi.stubEnv("STASH_AUTH_MODE", "google");
    vi.stubEnv("STASH_WEB_PORT", "5340");
    vi.stubEnv("STASH_PUBLIC_ORIGIN", "https://stash.example.com");
    vi.stubEnv("STASH_GOOGLE_CLIENT_ID", "cid");
    vi.stubEnv("STASH_GOOGLE_CLIENT_SECRET", "csec");
    vi.stubEnv("STASH_OWNER_EMAIL", "owner@example.com");

    const startRes = googleStart(new Request("https://stash.example.com/api/auth/google/start", { headers: { host: "stash.example.com" } }));
    expect(startRes.status).toBe(303);
    const rawCookie = startRes.cookies.get(FLOW_COOKIE)?.value;
    expect(rawCookie).toBeTruthy();

    const cbRes = await googleCallback(new Request(
      "https://stash.example.com/api/auth/google/callback?state=stale_state_0000000000000000000000000000000&code=abc",
      { headers: { host: "stash.example.com", cookie: `${FLOW_COOKIE}=${rawCookie}` } },
    ));
    expect(cbRes.status).toBe(400);
    // Must not emit a Set-Cookie clearing the newer flow cookie.
    expect(cbRes.headers.get("set-cookie")).toBeNull();
  });

  it("B05, B07, B08, B10, B11: site plan-store constructor key, >50 restore contentRev, .mov preview MIME, and incomplete restore check", async () => {
    const scope = fixtureScope();
    const store = getStore(scope);
    store.registerCanvas("c_site", "Site");
    const makes = new MakeStore(store);
    const make = makes.ensure({ canvasId: "c_site", frameId: "f_site", makeType: "site", title: "Demo Site" });

    // B07 & B11: section key "constructor" does not collide with Object.prototype
    const savedPlan = writeSitePlan(make.id, {
      sections: [{ key: "constructor", type: "hero", name: "Constructor", brief: "Hello", refs: [], scrollRole: "pin" }],
      palette: null,
      fontItemIds: [],
      mode: "scroll",
    });
    expect(savedPlan.sections[0]?.scrollRole).toBe("pin");
    expect(readSitePlan(make.id).sections[0]?.scrollRole).toBe("pin");

    // B10: contentRev follows >50 chained restores back to rev 1
    const versions = [
      { rev: 1, kind: "build" as const, fromRev: null, createdAt: "2027-01-01T00:00:00.000Z", label: "Build" },
      ...Array.from({ length: 60 }, (_, i) => ({
        rev: i + 2, kind: "restore" as const, fromRev: i + 1, createdAt: "2027-01-01T00:00:00.000Z", label: "Restore",
      })),
    ];
    const siteState = { makeId: make.id, canvasId: "c_site", frameId: "f_site", title: "Demo", rev: 61, pages: [], spec: null, versions } as unknown as SiteState;
    expect(contentRev(siteState, 61)).toBe(1);

    // B08: .mov served as video/quicktime
    makes.update(make.id, {}, { bumpRev: true });
    const r1 = siteRevDir(make.id, 1);
    const mediaDir = siteMediaDir(make.id);
    mkdirSync(r1, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    writeFileSync(join(r1, "index.html"), "<!doctype html><html><body>Hi</body></html>");
    writeFileSync(join(mediaDir, "clip.mov"), Buffer.from("ftypqt  "));
    const res = servePreview(new Request("http://127.0.0.1:5340/api/preview"), { makeId: make.id, rev: "1", path: ["media", "clip.mov"] }, false);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("video/quicktime");

    // B05: restoreSiteRev and exportSiteRev reject incomplete revision missing styles.css
    addMakeVersion(store, make.id, 1, "build", {
      rev: 1,
      kind: "build",
      createdAt: "2027-01-01T00:00:00.000Z",
      note: "Built",
      bytes: 10,
      fromRev: null,
      warnings: [],
      pages: [{ path: "index", title: "Home", file: "index.html" }],
    });
    makes.update(make.id, {}, { bumpRev: true });
    expect(existsSync(join(r1, "styles.css"))).toBe(false);
    await expect(restoreSiteRev(scope, make.id, { rev: 2, restoreRev: 1 })).rejects.toThrow(/styles\.css/i);
    await expect(exportSiteRev(make.id, 1, store)).rejects.toThrow(/styles\.css/i);
  });

  it("B16: agentSearch with match='any' and filters only (no q) returns filtered items", () => {
    const libDir = tempDir("stash-lib-b16-");
    writeFileSync(join(libDir, "library.json"), JSON.stringify({ version: 1, generated: "2027-01-01T00:00:00.000Z", items: [], boards: [] }));
    vi.stubEnv("STASH_DATA_HOME", libDir);
    const scope = fixtureScope();
    const store = getStore(scope);
    const img = store.putItem(buildUserItem({
      kind: "image",
      title: "Filter Only Test",
      payload: { media: { root: "remote", url: "https://example.com/filter-only.png" }, width: 100, height: 100 },
    }));
    const page = agentSearch({ kinds: "image" }, store, "any");
    expect(page.items.some((it) => it.id === img.id)).toBe(true);
  });
});
