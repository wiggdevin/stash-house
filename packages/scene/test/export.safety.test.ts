// Export without Blender: a fake Blender (a shell script) records what it was given and plays each outcome, so the
// result states (D5), the asset proof (B5), the process-group kill, the private job folder and the no-text-on-the-
// command-line rule are all tested on any machine with /bin/sh.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { exportStage, planExport } from "../src/export/index.ts";
import { blenderArgs } from "../src/export/run.ts";
import type { Snapshot } from "../src/types.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { pose } from "./fixtures/proof.ts";

const root = mkdtempSync(join(tmpdir(), "stash-scene-fake-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const SENTINEL = "Zq7-sentinel-Xv9";

let n = 0;
type Outcome = "ok" | "fail" | "hang" | "no-output" | "missing-member" | "empty-usdz";
/** A fake Blender. It records cwd, folder mode, argv and the script it was asked to run, starts a grandchild that
 * would outlive it, then plays the outcome. */
function fakeBlender(outcome: Outcome, memberIds: string[]) {
  const rec = join(root, `rec-${++n}`);
  const bin = join(root, `blender-${n}.sh`);
  const written = outcome === "missing-member" ? memberIds.slice(1) : memberIds;
  const stats = JSON.stringify({ blender: "fake 1.0", members: Object.fromEntries(written.map((id, i) => [id, { key: `member_${i}`, triangles: 12, joints: 0, textures: [] }])) });
  const play = {
    ok: `printf '%s' '${stats}' > stats.json; printf 'PK-fake-usdz' > stage.usdz; exit 0`,
    "missing-member": `printf '%s' '${stats}' > stats.json; printf 'PK-fake-usdz' > stage.usdz; exit 0`,
    "empty-usdz": `printf '%s' '${stats}' > stats.json; : > stage.usdz; exit 0`,
    "no-output": "exit 0",
    fail: "echo 'STAGE-EXPORT-ERROR: the fake failed on purpose' >&2; exit 1",
    hang: "sleep 60",
  }[outcome];
  writeFileSync(bin, `#!/bin/sh
REC='${rec}'
mkdir -p "$REC"
pwd > "$REC/cwd"
ls -ld . | cut -c1-10 > "$REC/mode"
for a in "$@"; do printf '%s\\n' "$a"; done > "$REC/argv"
prev=""
for a in "$@"; do if [ "$prev" = "--python" ]; then cat "$a" > "$REC/script"; fi; prev="$a"; done
sleep 60 > /dev/null 2>&1 &
echo $! > "$REC/grandchild"
${play}
`);
  chmodSync(bin, 0o755);
  const read = (f: string) => readFileSync(join(rec, f), "utf8");
  return { bin, rec, read };
}
function fakeChecker(code: number) {
  const bin = join(root, `usdchecker-${++n}.sh`);
  writeFileSync(bin, `#!/bin/sh\necho 'fake checker'\nexit ${code}\n`);
  chmodSync(bin, 0o755);
  return bin;
}
async function gone(pid: number): Promise<boolean> {
  for (let k = 0; k < 40; k++) {
    try { process.kill(pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return true; }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const base = cleanScene();
const bytes = Object.fromEntries(Object.values(base.assets).map((a) => [a.profile.digest, a.bytes]));
const ids = Object.keys(base.scene.members).sort();
const withSentinel = (): Snapshot => {
  const s = structuredClone(base.scene) as any;
  s.members.sign.source.text = `${SENTINEL} "$(touch pwned)" ; rm -rf ~`;
  s.members.sign.name = `${SENTINEL} name`;
  s.members.cake.name = `${SENTINEL}'; import os; os.system('x') #`;
  return build({ scene: s, shots: base.shots, assets: base.profiles });
};

describe("export results (D5)", () => {
  it("is ok only when the package is complete and the ARKit check passed", async () => {
    const fake = fakeBlender("ok", ids);
    const r = await exportStage(base.input, bytes, { blenderPath: fake.bin, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    if (r.status !== "ok") return;
    expect(r.revision).toBe(base.input.revision);
    expect(r.validation.state).toBe("passed");
    expect(r.omitted).toEqual([]);
    expect(r.bytes).toBe(r.usdz.length);
    expect(r.members.map((m) => m.id).sort()).toEqual(ids);
  });

  it("says unvalidated when there is no validator, and invalid when it fails", async () => {
    const saved = process.env.STASH_USDCHECKER_PATH;
    delete process.env.STASH_USDCHECKER_PATH;
    try {
      const r = await exportStage(base.input, bytes, { blenderPath: fakeBlender("ok", ids).bin, timeoutMs: 20_000 });
      expect(r).toMatchObject({ status: "unvalidated", validation: { state: "unavailable" } });
    } finally { if (saved !== undefined) process.env.STASH_USDCHECKER_PATH = saved; }
    const bad = await exportStage(base.input, bytes, { blenderPath: fakeBlender("ok", ids).bin, usdcheckerPath: fakeChecker(1), timeoutMs: 20_000 });
    expect(bad).toMatchObject({ status: "invalid", validation: { state: "failed" } });
  });

  it("says incomplete when a member was left out on purpose, naming it", async () => {
    const s = structuredClone(base.scene) as any;
    s.members.tree = { name: "the tree", role: "set", source: { kind: "empty" }, heightM: 0.05, initial: pose([0.08, 0, -0.06]), shown: true };
    const input = build({ scene: s, shots: base.shots, assets: base.profiles });
    const r = await exportStage(input, bytes, { blenderPath: fakeBlender("ok", ids).bin, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000 });
    expect(r).toMatchObject({ status: "incomplete", omitted: [{ id: "tree" }] });
  });

  it("says incomplete for a picture too, which is not in the 3D package yet", async () => {
    const s = structuredClone(base.scene) as any;
    s.members.poster = { name: "the poster", role: "set", source: { kind: "picture", asset: { itemId: "item-poster", digest: base.assets.cake.profile.digest } }, heightM: 0.05, initial: pose([0.08, 0, -0.06]), shown: true };
    const input = build({ scene: s, shots: base.shots, assets: base.profiles });
    const r = await exportStage(input, bytes, { blenderPath: fakeBlender("ok", ids).bin, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000 });
    expect(r).toMatchObject({ status: "incomplete", omitted: [{ id: "poster", reason: expect.stringMatching(/picture/) }] });
  });

  it("fails, never ok, when the package is missing, empty or short of a member", async () => {
    for (const [outcome, reason] of [["no-output", "error"], ["empty-usdz", "empty"], ["missing-member", "empty"], ["fail", "error"]] as const) {
      const r = await exportStage(base.input, bytes, { blenderPath: fakeBlender(outcome, ids).bin, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000 });
      expect(r, outcome).toMatchObject({ status: "failed", reason });
    }
  });
});

describe("the files given are the files the stage uses (B5)", () => {
  it("refuses wrong bytes, a missing model and an empty stage before starting Blender", async () => {
    const wrong = { ...bytes, [base.assets.ava.profile.digest]: base.assets.bo.bytes };
    expect(planExport(base.input, wrong)).toMatchObject({ ok: false, reason: "asset-mismatch", message: expect.stringContaining("Ava") });
    const missing = { ...bytes };
    delete missing[base.assets.cake.profile.digest];
    expect(planExport(base.input, missing)).toMatchObject({ ok: false, reason: "missing-model", message: expect.stringContaining("the cake") });
    const s = structuredClone(base.scene) as any;
    s.members = { tree: { name: "the tree", role: "set", source: { kind: "empty" }, heightM: 0.05, initial: pose([0, 0, 0]), shown: true } };
    s.beats = {};
    const empty = build({ scene: s, shots: base.shots, assets: base.profiles });
    expect(planExport(empty, bytes)).toMatchObject({ ok: false, reason: "empty" });
    // And exportStage reports them as failures without running the tool.
    const fake = fakeBlender("ok", ids);
    expect(await exportStage(base.input, wrong, { blenderPath: fake.bin, timeoutMs: 20_000 })).toMatchObject({ status: "failed", reason: "asset-mismatch" });
    expect(existsSync(fake.rec)).toBe(false);
  });
});

describe("the job folder and the tool's processes", () => {
  it("runs in a private folder that is removed after success, failure and timeout, and kills the whole group", async () => {
    for (const outcome of ["ok", "fail", "hang"] as const) {
      const fake = fakeBlender(outcome, ids);
      const r = await exportStage(base.input, bytes, { blenderPath: fake.bin, usdcheckerPath: fakeChecker(0), timeoutMs: outcome === "hang" ? 1500 : 20_000 });
      if (outcome === "hang") expect(r).toMatchObject({ status: "failed", reason: "timeout" });
      const dir = fake.read("cwd").trim();
      expect(fake.read("mode").trim(), outcome).toBe("drwx------");
      expect(existsSync(dir), `${outcome}: job folder left behind`).toBe(false);
      // The grandchild the tool started is gone too: the kill reached the whole process group.
      expect(await gone(Number(fake.read("grandchild").trim())), `${outcome}: grandchild survived`).toBe(true);
    }
  }, 30_000);

  it("stops the whole group and removes the folder when the export is cancelled", async () => {
    const fake = fakeBlender("hang", ids);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 800);
    const r = await exportStage(base.input, bytes, { blenderPath: fake.bin, timeoutMs: 20_000, signal: ac.signal });
    expect(r).toMatchObject({ status: "failed", reason: "cancelled" });
    expect(existsSync(fake.read("cwd").trim())).toBe(false);
    expect(await gone(Number(fake.read("grandchild").trim()))).toBe(true);
  });

  it("never puts text from the scene or a file on the command line or into the script", async () => {
    const input = withSentinel();
    const fake = fakeBlender("ok", ids);
    const r = await exportStage(input, bytes, { blenderPath: fake.bin, usdcheckerPath: fakeChecker(0), timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    const argv = fake.read("argv"), script = fake.read("script");
    expect(script.length).toBeGreaterThan(1000);
    expect(argv).not.toContain(SENTINEL);
    expect(script).not.toContain(SENTINEL);
    // Every argument is a fixed flag or a path inside the job folder.
    const dir = fake.read("cwd").trim().replace(/^\/private\//, "/");
    const args = argv.trim().split("\n").map((a) => a.replace(/^\/private\//, "/"));
    expect(args).toEqual(blenderArgs(join(dir, "export_stage.py"), join(dir, "data.json"), dir));
    // The fixed script is the one shipped with the package, byte for byte.
    expect(script).toBe(readFileSync(new URL("../src/export/blender/export_stage.py", import.meta.url), "utf8"));
  });
});
