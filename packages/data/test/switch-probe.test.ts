/** The switch tool's probe, on any system: switch-small.test.ts needs a Mac. No real launchctl, lsof or plutil runs here. */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDirs } from "./fixture-store";
// @ts-expect-error plain ESM tool without types
import * as core from "../../../tools/switch/core.mjs";
// @ts-expect-error plain ESM tool without types
import { testConfig } from "../../../tools/switch/test-config.mjs";

type Answers = { health: number; root: number; items: number };
const OPEN: Answers = { health: 200, root: 200, items: 200 }, GOOGLE: Answers = { health: 200, root: 403, items: 403 };
const BEFORE_HEALTH: Answers = { health: 404, root: 200, items: 200 };
const quick = { log: () => {}, probeTries: 2, baselineTries: 2, probeGapMs: 0, stopWaitMs: 0 };

const temp = tempDirs();
let servers: Server[] = [];
const stop = async () => { await Promise.all(servers.splice(0).map((s) => new Promise((done) => s.close(done)))); };
afterEach(async () => { await stop(); vi.unstubAllEnvs(); temp.clean(); });

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

/** A web server that gives `answers` (read at each request) and a sync server that only accepts, under one test config. */
async function service(answers: Answers) {
  const root = realpathSync(temp.make("switch-probe-")), asked: string[] = [];
  vi.stubEnv("HOME", root); // the operator's own release pair is not read
  const syncPort = await listen(createServer((s) => s.end()));
  const webPort = await listen(createHttpServer((q, s) => {
    asked.push(`${q.method} ${q.headers.host} ${q.url}`);
    if (q.url === "/api/health" && answers.health === 0) { q.socket.destroy(); return; }
    const status = { "/api/health": answers.health, "/": answers.root, "/api/items?limit=1": answers.items }[q.url!] ?? 500;
    s.writeHead(status, { connection: "close", ...(status === 303 ? { location: "/auth/sign-in" } : {}) }); s.end();
  }));
  const release = (name: string) => { const d = join(root, name); mkdirSync(d); return d; };
  const cfg = core.checkConfig({ ...testConfig(root, { oldRelease: release("old-build"), newRelease: release("new-build") }), webPort, syncPort });
  return { cfg, asked, root };
}

describe("switch probe", () => {
  it.each<[string, Answers]>([["with sign-in off", OPEN], ["with sign-in on", GOOGLE], ["on a release from before the health route", BEFORE_HEALTH]])("passes %s", async (_name, answers) => {
    const { cfg, asked } = await service(answers);
    expect(await core.probe(cfg, quick)).toEqual({ ok: true, ...answers, sync: true, tries: 1 });
    expect(asked.sort()).toEqual(["/", "/api/health", "/api/items?limit=1"].map((p) => `GET 127.0.0.1:${cfg.webPort} ${p}`));
  });

  it.each<[string, Answers]>([
    ["stores that do not open, sign-in off", { ...OPEN, health: 503 }],
    ["stores that do not open, sign-in on", { ...GOOGLE, health: 503 }],
    ["a broken page", { ...OPEN, root: 500 }],
    ["a broken items route", { ...OPEN, items: 500 }],
    ["the items refused and the page served", { ...OPEN, items: 403 }],
    ["the page refused and the items served", { ...GOOGLE, items: 200 }],
    ["a broken items route, sign-in on", { ...GOOGLE, items: 500 }],
    ["a health check that fails", { ...OPEN, health: 500 }],
    ["a health check that never answers", { ...OPEN, health: 0 }],
    ["pages that ask for a sign-in", { ...OPEN, root: 303, items: 401 }],
    ["a refused health check", { ...OPEN, health: 403 }],
    ["sign-in on, on a release from before the health route", { health: 403, root: 403, items: 403 }],
    ["no health route and refused pages", { health: 404, root: 403, items: 403 }],
    ["a server that fails every request", { health: 500, root: 500, items: 500 }],
  ])("fails on %s", async (_name, answers) => {
    const { cfg } = await service(answers);
    expect(await core.probe(cfg, quick)).toEqual({ ok: false, ...answers, sync: true, tries: 2 });
  });

  it("fails without the sync server, and with no server at all", async () => {
    const { cfg } = await service(GOOGLE), [sync] = servers.splice(0, 1);
    await new Promise((done) => sync!.close(done));
    expect(await core.probe(cfg, quick)).toEqual({ ok: false, ...GOOGLE, sync: false, tries: 2 });
    await stop();
    expect(await core.probe(cfg, quick)).toEqual({ ok: false, health: 0, root: 0, items: 0, sync: false, tries: 2 });
  });

  it("asks again until the stores open", async () => {
    const answers = { ...GOOGLE, health: 503 }, { cfg } = await service(answers);
    expect(await core.probe(cfg, { ...quick, probeTries: 5, sleep: async () => { answers.health = 200; } })).toMatchObject({ ok: true, tries: 2 });
  });

  it.each<[string, Answers, Record<string, string>]>([
    ["sign-in on", GOOGLE, { outcome: "SWITCHED" }], ["sign-in on and stores that do not open", { ...GOOGLE, health: 503 }, { outcome: "HOLD", why: "probes fail" }],
  ])("status with %s", async (_name, answers, expected) => {
    const { cfg, root } = await service(answers), out = (stdout = "") => ({ status: 0, signal: null, error: null, stdout, stderr: "" });
    mkdirSync(join(root, "data"));
    for (const s of ["", "-wal", "-shm"]) writeFileSync(cfg.db + s, "");
    const run = (cmd: string, args: string[]) => {
      if (cmd === "launchctl" && args[0] === "list") return out();
      if (cmd === "lsof") return out(args.includes("cwd") ? `p4242\nn${realpathSync(cfg.newRelease)}/apps/web\n` : "4242\n");
      if (cmd === "plutil" && args[0] === "-extract") return out(cfg.newRelease + "\n");
      throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
    };
    expect(await core.status(cfg, { ...quick, run })).toMatchObject(expected);
  });

  it("starts no switch while the running release cannot open its stores", async () => {
    const { cfg } = await service({ ...OPEN, health: 503 });
    expect(await core.main(cfg, ["switch"], { ...quick, run: () => { throw new Error("nothing may run"); } })).toBe(core.REFUSED_EXIT);
  });

  it("starts a switch from a release that has no health route yet", async () => {
    const { cfg } = await service(BEFORE_HEALTH), calls: string[] = [];
    // The fake proves nothing stopped, so the switch holds at once. That it got past its baseline is the point.
    const run = (cmd: string, args: string[]) => { calls.push(`${cmd} ${args[0]}`); return { status: 1, signal: null, error: null, stdout: "", stderr: "" }; };
    expect(await core.main(cfg, ["switch"], { ...quick, run })).toBe(core.OUTCOMES.HOLD.exit);
    expect(calls.slice(0, 2)).toEqual(["launchctl bootout", "launchctl bootout"]);
  });
});
