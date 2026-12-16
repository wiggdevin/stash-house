/**
 * tools/check.sh refuses to run while STASH_DB, STASH_CANVAS_DB or STASH_STORE_MEDIA points into a live data folder.
 * Each case copies check.sh into a throwaway repo under the system temp folder and runs it with a stub `pnpm` first on
 * PATH: a value the guard lets through reaches the stub, which prints PASSED-GUARD and exits 7. Nothing here reads or
 * writes this checkout's data/ or runs a real check. Needs only bash, git and node (runs on Linux CI too).
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
let T = "";

const liveMjs = (db: unknown) =>
  `export const LIVE = /* LIVE-JSON-BEGIN */ ${JSON.stringify({ db, webPort: 5340 }, null, 2)} /* LIVE-JSON-END */;\n`;

/** A throwaway repo holding this checkout's check.sh and live-value reader, with its own data/ and live.mjs. */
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

function run(script: string, values: { db: string; canvas: string; store: string }) {
  const r = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${join(T, "bin")}:${process.env.PATH}`,
      HOME: T,
      STASH_DB: values.db,
      STASH_CANVAS_DB: values.canvas,
      STASH_STORE_MEDIA: values.store,
    },
  });
  return { status: r.status, out: r.stdout + r.stderr, passed: r.stdout.includes("PASSED-GUARD") };
}

const safe = () => ({ db: join(T, "safe/stash.db"), canvas: join(T, "safe/canvas.db"), store: join(T, "safe/store") });
const refused = (r: ReturnType<typeof run>, pattern: RegExp) => {
  expect(r.passed, r.out).toBe(false);
  expect(r.status, r.out).toBe(2);
  expect(r.out).toMatch(pattern);
};

beforeAll(() => {
  T = realpathSync(mkdtempSync(join(tmpdir(), "check-guard-")));
  mkdirSync(join(T, "bin"));
  mkdirSync(join(T, "safe/store"), { recursive: true });
  writeFileSync(join(T, "bin/pnpm"), "#!/bin/sh\necho PASSED-GUARD\nexit 7\n", { mode: 0o755 });
});
afterAll(() => {
  if (T) rmSync(T, { recursive: true, force: true });
});

describe("tools/check.sh live data guard", () => {
  it("plain paths under a temp folder pass the guard", () => {
    const repo = fakeRepo(join(T, "plain"), liveMjs(join(T, "plain-live/data/stash.db")));
    const r = run(join(repo, "tools/check.sh"), safe());
    expect(r.passed, r.out).toBe(true);
    expect(r.status).toBe(7);
  });

  it("a symbolic link to a file in data/ is refused", () => {
    const repo = fakeRepo(join(T, "file-link"), liveMjs(join(T, "file-link-live/data/stash.db")));
    mkdirSync(join(T, "links"), { recursive: true });
    symlinkSync(join(repo, "data/stash.db"), join(T, "links/stash.db"));
    refused(run(join(repo, "tools/check.sh"), { ...safe(), db: join(T, "links/stash.db") }), /STASH_DB points into the live data\/ folder/);
  });

  it("a symbolic link inside data/ that points outside it is refused", () => {
    const repo = fakeRepo(join(T, "inner-link"), liveMjs(join(T, "inner-link-live/data/stash.db")));
    writeFileSync(join(T, "safe/outside.db"), "");
    symlinkSync(join(T, "safe/outside.db"), join(repo, "data/out.db"));
    refused(run(join(repo, "tools/check.sh"), { ...safe(), db: join(repo, "data/out.db") }), /STASH_DB points into the live data\/ folder/);
  });

  it("a link whose target climbs out of a linked folder with .. is resolved physically and refused", () => {
    const repo = fakeRepo(join(T, "hop"), liveMjs(join(T, "hop-live/data/stash.db")));
    mkdirSync(join(repo, "data/sub"));
    mkdirSync(join(T, "hop-links"));
    symlinkSync(join(repo, "data/sub"), join(T, "hop-links/hop"));
    symlinkSync("hop/../stash.db", join(T, "hop-links/link.db")); // opens <repo>/data/stash.db
    refused(run(join(repo, "tools/check.sh"), { ...safe(), db: join(T, "hop-links/link.db") }), /STASH_DB points into the live data\/ folder/);
  });

  it("a media folder link inside data/ that points outside it is refused", () => {
    const repo = fakeRepo(join(T, "media-link"), liveMjs(join(T, "media-link-live/data/stash.db")));
    mkdirSync(join(T, "safe/outside-media"));
    symlinkSync(join(T, "safe/outside-media"), join(repo, "data/media"));
    refused(run(join(repo, "tools/check.sh"), { ...safe(), store: join(repo, "data/media") }), /STASH_STORE_MEDIA points into the live data\/ folder/);
  });

  it("a link target with .. after a folder that does not exist yet is refused", () => {
    const repo = fakeRepo(join(T, "dotdot"), liveMjs(join(T, "dotdot-live/data/stash.db")));
    mkdirSync(join(T, "dotdot-links"));
    // Once a writer creates <links>/nope, this names <repo>/data/new.db.
    symlinkSync("nope/../../dotdot/data/new.db", join(T, "dotdot-links/link.db"));
    refused(run(join(repo, "tools/check.sh"), { ...safe(), db: join(T, "dotdot-links/link.db") }), /'\.\.'/);
  });

  it("a worktree's check refuses the main checkout's data/", () => {
    const main = fakeRepo(join(T, "main"), liveMjs(join(T, "main-live/data/stash.db")));
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: T } });
      expect(r.status, r.stderr).toBe(0);
    };
    git("-C", main, "init", "-q");
    git("-C", main, "add", "tools");
    git("-C", main, "commit", "-qm", "init");
    git("-C", main, "worktree", "add", "-q", join(T, "wt"));
    refused(run(join(T, "wt/tools/check.sh"), { ...safe(), db: join(main, "data/stash.db") }), /live data\/ folder \(.*\/main\/data\)/);
  });

  it("the folder of the database live.mjs names is refused", () => {
    const repo = fakeRepo(join(T, "named"), liveMjs(join(T, "named-live/data/stash.db")));
    mkdirSync(join(T, "named-live/data"), { recursive: true });
    refused(run(join(repo, "tools/check.sh"), { ...safe(), canvas: join(T, "named-live/data/canvas.db") }), /STASH_CANVAS_DB points into the live data\/ folder/);
  });

  it("the live folder is found when live.mjs holds its JSON on one line", () => {
    const repo = fakeRepo(join(T, "one-line"), `export const LIVE = /* LIVE-JSON-BEGIN */ {"db":"${join(T, "one-line-live/data/stash.db")}"} /* LIVE-JSON-END */;\n`);
    refused(run(join(repo, "tools/check.sh"), { ...safe(), store: join(T, "one-line-live/data/store") }), /STASH_STORE_MEDIA points into the live data\/ folder/);
  });

  // Kept on purpose: the public export redacts live.mjs to this exact form (`/Users/owner/...`), which must not fail
  // closed. On Linux CI /Users does not exist either; the next case covers a missing first folder explicitly.
  it("a live.mjs path that does not exist (the redacted public copy) still lets safe paths pass", () => {
    const repo = fakeRepo(join(T, "redacted"), liveMjs("/Users/owner/projects/stash-house-v2/data/stash.db"));
    expect(run(join(repo, "tools/check.sh"), safe()).passed).toBe(true);
  });

  it("a live.mjs path whose first folder does not exist (as on Linux CI) is resolved and still refused", () => {
    const live = "/no-such-root-check-guard/proj/data/stash.db";
    const repo = fakeRepo(join(T, "no-root"), liveMjs(live));
    expect(run(join(repo, "tools/check.sh"), safe()).passed).toBe(true);
    refused(run(join(repo, "tools/check.sh"), { ...safe(), db: "/no-such-root-check-guard/proj/data/x.db" }), /STASH_DB points into the live data\/ folder \(\/no-such-root-check-guard\/proj\/data\)/);
  });

  const unreadable: [string, string | null][] = [
    ["missing", null],
    ["without the LIVE-JSON block", 'export const LIVE = { "db": "/x/data/stash.db" };\n'],
    ["with a db key renamed", liveMjs(undefined).replace('"webPort"', '"database": "/x/data/stash.db", "webPort"')],
    ["with a relative db path", liveMjs("data/stash.db")],
  ];
  for (const [label, live] of unreadable) {
    it(`fails closed when live.mjs is ${label}`, () => {
      const repo = fakeRepo(join(T, "bad-" + label.replace(/\W+/g, "-")), live);
      refused(run(join(repo, "tools/check.sh"), safe()), /live database path|live\.mjs/);
    });
  }

  it("a symbolic link loop is refused", () => {
    const repo = fakeRepo(join(T, "loop"), liveMjs(join(T, "loop-live/data/stash.db")));
    mkdirSync(join(T, "loopdir"), { recursive: true });
    symlinkSync("b", join(T, "loopdir/a"));
    symlinkSync("a", join(T, "loopdir/b"));
    refused(run(join(repo, "tools/check.sh"), { ...safe(), db: join(T, "loopdir/a") }), /too many symbolic links/);
  });
});
