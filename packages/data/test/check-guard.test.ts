import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
let T = "";
const liveMjs = (db: unknown) => `export const LIVE = /* LIVE-JSON-BEGIN */ ${JSON.stringify({ db, webPort: 5340 }, null, 2)} /* LIVE-JSON-END */;\n`;

function fakeRepo(dir: string, live: string | null) {
  mkdirSync(join(dir, "tools/switch"), { recursive: true });
  mkdirSync(join(dir, "data"), { recursive: true });
  copyFileSync(join(repoRoot, "tools/check.sh"), join(dir, "tools/check.sh"));
  const reader = join(repoRoot, "tools/switch/live-values.mjs");
  if (existsSync(reader)) copyFileSync(reader, join(dir, "tools/switch/live-values.mjs"));
  if (live !== null) writeFileSync(join(dir, "tools/switch/live.mjs"), live);
  writeFileSync(join(dir, "data/stash.db"), "");
  return dir;
}

function run(script: string, v: { db: string; canvas: string; store: string }) {
  const r = spawnSync("bash", [script], { encoding: "utf8", env: { PATH: `${join(T, "bin")}:${process.env.PATH}`, HOME: T, STASH_DB: v.db, STASH_CANVAS_DB: v.canvas, STASH_STORE_MEDIA: v.store } });
  return { status: r.status, out: r.stdout + r.stderr, passed: r.stdout.includes("PASSED-GUARD") };
}
const safe = () => ({ db: join(T, "safe/stash.db"), canvas: join(T, "safe/canvas.db"), store: join(T, "safe/store") });
const refused = (r: ReturnType<typeof run>, pattern: RegExp) => { expect([r.passed, r.status], r.out).toEqual([false, 2]); expect(r.out).toMatch(pattern); };

beforeAll(() => {
  T = realpathSync(mkdtempSync(join(tmpdir(), "check-guard-")));
  mkdirSync(join(T, "bin")); mkdirSync(join(T, "safe/store"), { recursive: true });
  writeFileSync(join(T, "bin/pnpm"), "#!/bin/sh\necho PASSED-GUARD\nexit 7\n", { mode: 0o755 });
});
afterAll(() => { if (T) rmSync(T, { recursive: true, force: true }); });

// Every test here starts real scripts, up to dozens each: 1 to 2 s alone, but over 25 s when all packages start their
// tests at once on a busy Mac. The limit only has to end a hang.
vi.setConfig({ testTimeout: 120_000 });

describe("tools/check.sh live data guard", () => {
  it("allows safe temp paths and redacted/nonexistent live paths while refusing live/symlink/worktree/loop paths", () => {
    const plain = fakeRepo(join(T, "plain"), liveMjs(join(T, "plain-live/data/stash.db")));
    expect(run(join(plain, "tools/check.sh"), safe())).toMatchObject({ passed: true, status: 7 });

    const red = fakeRepo(join(T, "redacted"), liveMjs("/Users/owner/projects/stash-house-v2/data/stash.db"));
    expect(run(join(red, "tools/check.sh"), safe()).passed).toBe(true);

    const noRoot = fakeRepo(join(T, "no-root"), liveMjs("/no-such-root-check-guard/proj/data/stash.db"));
    expect(run(join(noRoot, "tools/check.sh"), safe()).passed).toBe(true);
    refused(run(join(noRoot, "tools/check.sh"), { ...safe(), db: "/no-such-root-check-guard/proj/data/x.db" }), /STASH_DB points into the live data\/ folder \(\/no-such-root-check-guard\/proj\/data\)/);

    // Symlink to data/, link inside data/ pointing out, hop with .., media link, nonexistent parent .., loop.
    mkdirSync(join(T, "links"), { recursive: true });
    symlinkSync(join(plain, "data/stash.db"), join(T, "links/stash.db"));
    refused(run(join(plain, "tools/check.sh"), { ...safe(), db: join(T, "links/stash.db") }), /STASH_DB points into the live data\/ folder/);

    writeFileSync(join(T, "safe/outside.db"), ""); symlinkSync(join(T, "safe/outside.db"), join(plain, "data/out.db"));
    refused(run(join(plain, "tools/check.sh"), { ...safe(), db: join(plain, "data/out.db") }), /STASH_DB points into the live data\/ folder/);

    mkdirSync(join(plain, "data/sub")); symlinkSync(join(plain, "data/sub"), join(T, "links/hop")); symlinkSync("hop/../stash.db", join(T, "links/hop.db"));
    refused(run(join(plain, "tools/check.sh"), { ...safe(), db: join(T, "links/hop.db") }), /STASH_DB points into the live data\/ folder/);

    mkdirSync(join(T, "safe/outside-media")); symlinkSync(join(T, "safe/outside-media"), join(plain, "data/media"));
    refused(run(join(plain, "tools/check.sh"), { ...safe(), store: join(plain, "data/media") }), /STASH_STORE_MEDIA points into the live data\/ folder/);

    symlinkSync("nope/../../plain/data/new.db", join(T, "links/dotdot.db"));
    refused(run(join(plain, "tools/check.sh"), { ...safe(), db: join(T, "links/dotdot.db") }), /'\.\.'/);

    symlinkSync("b", join(T, "links/a")); symlinkSync("a", join(T, "links/b"));
    refused(run(join(plain, "tools/check.sh"), { ...safe(), db: join(T, "links/a") }), /too many symbolic links/);

    // Named live.mjs folder & single-line LIVE JSON.
    mkdirSync(join(T, "plain-live/data"), { recursive: true });
    refused(run(join(plain, "tools/check.sh"), { ...safe(), canvas: join(T, "plain-live/data/canvas.db") }), /STASH_CANVAS_DB points into the live data\/ folder/);
    const oneLine = fakeRepo(join(T, "one-line"), `export const LIVE = /* LIVE-JSON-BEGIN */ {"db":"${join(T, "one-line-live/data/stash.db")}"} /* LIVE-JSON-END */;\n`);
    refused(run(join(oneLine, "tools/check.sh"), { ...safe(), store: join(T, "one-line-live/data/store") }), /STASH_STORE_MEDIA points into the live data\/ folder/);

    // Worktree refuses main checkout data/.
    const main = fakeRepo(join(T, "main"), liveMjs(join(T, "main-live/data/stash.db")));
    const git = (...args: string[]) => expect(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: T } }).status).toBe(0);
    git("-C", main, "init", "-q"); git("-C", main, "add", "tools"); git("-C", main, "commit", "-qm", "init"); git("-C", main, "worktree", "add", "-q", join(T, "wt"));
    refused(run(join(T, "wt/tools/check.sh"), { ...safe(), db: join(main, "data/stash.db") }), /live data\/ folder \(.*\/main\/data\)/);
  });

  it("protects the separate service checkout from the public clone, including links", () => {
    const dir = fakeRepo(join(T, "public"), null);
    copyFileSync(join(repoRoot, "tools/switch/live.mjs"), join(dir, "tools/switch/live.mjs"));
    const script = join(dir, "tools/check.sh"), live = join(T, "projects/stash-house-v2/data");
    mkdirSync(live, { recursive: true });
    symlinkSync(live, join(T, "via-link"));
    // A broken operator release file must neither disable the guard nor block safe tests.
    mkdirSync(join(T, ".config/stash-house"), { recursive: true });
    writeFileSync(join(T, ".config/stash-house/releases.json"), "{invalid");
    expect(run(script, safe()).passed).toBe(true);
    refused(run(script, { ...safe(), db: join(live, "stash.db") }), /STASH_DB points into/);
    refused(run(script, { ...safe(), canvas: join(T, "via-link/canvas.db") }), /STASH_CANVAS_DB points into/);
    refused(run(script, { ...safe(), store: join(live, "store") }), /STASH_STORE_MEDIA points into/);
  });

  it("requires a valid local release pair for operations and keeps the service paths fixed", () => {
    const home = join(T, "operator"), dir = join(home, ".config/stash-house");
    mkdirSync(dir, { recursive: true });
    const load = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { liveValues } from "./tools/switch/live-values.mjs";
      console.log(JSON.stringify(liveValues(undefined, true)));
    `], { cwd: repoRoot, env: { HOME: home }, encoding: "utf8" });
    expect(load().status).toBe(1);
    const status = () => spawnSync(process.execPath, ["tools/switch/live.mjs", "status"], {
      cwd: repoRoot, env: { HOME: home }, encoding: "utf8",
    });
    for (const invalid of [null, "{invalid"]) {
      if (invalid) writeFileSync(join(dir, "releases.json"), invalid);
      const result = status();
      expect(result.status, result.stderr).toBe(40);
      expect(JSON.parse(result.stdout)).toMatchObject({ refused: true, error: expect.stringContaining("releases.json") });
    }
    const set = (id: string) => writeFileSync(join(dir, "releases.json"), JSON.stringify({
      oldRelease: "123abcd", newRelease: id, db: "/unrelated/example.db",
    }));
    for (const invalid of ["../456def0", "123abcd", ""]) {
      set(invalid);
      expect(load().status).toBe(1);
    }
    set("456def0");
    expect(JSON.parse(load().stdout)).toMatchObject({
      db: join(home, "projects/stash-house-v2/data/stash.db"),
      oldRelease: join(home, ".local/share/stash-house-v2/releases/123abcd"),
      newRelease: join(home, ".local/share/stash-house-v2/releases/456def0"),
    });
  });

  it.each([
    ["missing", null],
    ["without block", 'export const LIVE = { "db": "/x/data/stash.db" };\n'],
    ["renamed db key", liveMjs(undefined).replace('"webPort"', '"database": "/x/data/stash.db", "webPort"')],
    ["relative db path", liveMjs("data/stash.db")],
  ])("fails closed when live.mjs is %s", (label, live) => {
    const repo = fakeRepo(join(T, "bad-" + label.replace(/\W+/g, "-")), live);
    refused(run(join(repo, "tools/check.sh"), safe()), /live database path|live\.mjs/);
  });
});
