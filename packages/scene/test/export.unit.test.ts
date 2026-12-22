// Export plumbing that needs no Blender: tool resolution, the process runner, and the card files.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { beatsJson, cardJson, continuityJson, exportedDuration, exportStage, resolveTools, runProcess, scrubbedEnv } from "../src/export/index.ts";
import { makeInput } from "../src/revision.ts";
import { cleanScene } from "./fixtures/clean.ts";

const dir = mkdtempSync(join(tmpdir(), "stash-scene-unit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("tools", () => {
  it("guesses nothing: no option and no env var means no tool", () => {
    expect(resolveTools({}, {})).toEqual({ blender: null, usdchecker: null });
    expect(resolveTools({ blenderPath: "blender" }, {}).blender).toBeNull(); // relative paths are refused
    expect(resolveTools({}, { STASH_BLENDER_PATH: "/bin/sh" }).blender).toBe("/bin/sh");
    expect(resolveTools({}, { STASH_BLENDER_PATH: join(dir, "missing") }).blender).toBeNull();
  });

  it("reports needs-blender as a result, not a crash", async () => {
    const { input } = cleanScene();
    const r = await exportStage(input, {}, { blenderPath: join(dir, "missing") });
    expect(r).toMatchObject({ status: "needs-blender", message: expect.stringContaining("Blender") });
  });
});

describe("runProcess", () => {
  it("passes only the scrubbed environment", async () => {
    const env = scrubbedEnv(dir);
    const r = await runProcess("/usr/bin/env", [], { cwd: dir, env, timeoutMs: 5000 });
    const keys = r.stdout.trim().split("\n").map((l) => l.split("=")[0]).sort();
    expect(keys).toEqual(Object.keys(env).sort());
    expect(r.stdout).toContain(`HOME=${dir}`);
  });
  it("kills a process that runs too long", async () => {
    const r = await runProcess("/bin/sleep", ["30"], { cwd: dir, env: scrubbedEnv(dir), timeoutMs: 200 });
    expect(r).toMatchObject({ timedOut: true, cancelled: false, code: null, signal: "SIGKILL" });
    expect(r.ms).toBeLessThan(5000);
  });
  it("cancels on abort, including an abort before the start", async () => {
    const ac = new AbortController();
    const p = runProcess("/bin/sleep", ["30"], { cwd: dir, env: scrubbedEnv(dir), timeoutMs: 10_000, signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    expect(await p).toMatchObject({ cancelled: true, timedOut: false, signal: "SIGKILL" });
    const pre = new AbortController(); pre.abort();
    expect(await runProcess("/bin/sleep", ["30"], { cwd: dir, env: scrubbedEnv(dir), timeoutMs: 10_000, signal: pre.signal })).toMatchObject({ cancelled: true, ms: 0 });
  });
  it("refuses a relative tool path", async () => {
    await expect(runProcess("sleep", ["1"], { cwd: dir, env: scrubbedEnv(dir), timeoutMs: 1000 })).rejects.toThrow(/absolute/);
  });
});

describe("card files", () => {
  const { input, shots } = cleanScene();

  it("card.json has no version field, the card width, and a whole-frame duration", () => {
    const card = cardJson(input, { id: "card-1", title: "A test card", triggerImage: "front.jpg", audio: [{ src: "song.m4a", loop: false }] });
    expect(card).not.toHaveProperty("version");
    expect(card.trigger).toEqual({ image: "front.jpg", widthMeters: input.scene.card.widthM });
    expect(card.duration).toBe(3.5);
    expect(card.layers).toEqual([
      { kind: "model", src: "stage.usdz", position: [0, 0, 0], fit: false, loop: false },
      { kind: "audio", src: "song.m4a", loop: false },
    ]);
    expect(exportedDuration(1.01)).toBeCloseTo(25 / 24, 12);
    expect(exportedDuration(2)).toBe(2);
  });

  it("beats.json follows the storyboard and notes fades and missing action", () => {
    const fadeShots = [{ ...shots[0]!, transition: "fade" as const }, shots[1]!, { id: "shot-z", title: "Ending", caption: "Bow.", durationS: 1, transition: "cut" as const }];
    const inp = makeInput(input.scene, fadeShots, input.assets);
    const beats = beatsJson(inp, cardJson(inp, { id: "c", title: "t", triggerImage: "f.jpg" }));
    expect(beats.map((b) => [b.n, b.title, b.seconds])).toEqual([[1, shots[0]!.title, 2], [2, shots[1]!.title, 1.5], [3, "Ending", 1]]);
    expect(beats[0]!.notes).toMatch(/fades here/);
    expect(beats[2]!.notes).toMatch(/No action yet/);
    expect(beats[1]).not.toHaveProperty("notes");
    expect(beats[0]!.sound).toBe("none");
  });

  it("continuity.json counts by severity and refuses results from another revision", () => {
    const issues = check(input);
    const c = continuityJson(input, issues);
    expect(c.revision).toBe(input.revision);
    expect(c.counts.unverified).toBe(issues.length);
    const moved = makeInput(input.scene, [shots[1]!, shots[0]!], input.assets);
    expect(() => continuityJson(moved, issues)).toThrow(/another revision/);
  });
});
