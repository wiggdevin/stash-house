// Export plumbing that needs no Blender: tool resolution, the process runner, and the card files.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { beatsJson, cardJson, continuityJson, exportedDuration, exportStage, resolveTools, runProcess, scrubbedEnv } from "../src/export/index.ts";
import { PLAYER_LAYER_FIELDS } from "../src/export/files.ts";
import { build } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";
import { planExport } from "../src/export/plan.ts";
import { inspectGlb } from "../src/glb/index.ts";
import { editGlbJson, makePropGlb } from "./fixtures/glb-writer.ts";
import { proofAssets, proofScene } from "./fixtures/proof.ts";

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
    const r = await exportStage(input, {}, { assetsTrusted: true, blenderPath: join(dir, "missing") });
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
    const card = cardJson(input, { id: "card-1", title: "A test card", triggerImage: "front.jpg", audio: [{ file: "song.m4a", loop: false }] });
    expect(card).not.toHaveProperty("version");
    expect(card.trigger).toEqual({ image: "front.jpg", widthMeters: input.scene.card.widthM });
    expect(card.duration).toBe(3.5);
    expect(card.layers).toEqual([
      { kind: "model", file: "stage.usdz", position: [0, 0, 0], fit: false, loop: false },
      { kind: "audio", file: "song.m4a", loop: false },
    ]);
    expect(exportedDuration(1.01)).toBeCloseTo(25 / 24, 12);
    expect(exportedDuration(2)).toBe(2);
  });

  it("card.json uses only fields the player reads", () => {
    const card = cardJson(input, { id: "card-1", title: "A test card", triggerImage: "front.jpg", audio: [{ file: "song.m4a", loop: true, start: 0.5, end: 3, volume: 0.8 }] });
    expect(Object.keys(card).sort()).toEqual(["duration", "id", "layers", "title", "trigger"]);
    expect(Object.keys(card.trigger).sort()).toEqual(["image", "widthMeters"]);
    const allowed = new Set<string>(PLAYER_LAYER_FIELDS);
    for (const layer of card.layers) for (const k of Object.keys(layer)) expect(allowed.has(k), `layer field "${k}"`).toBe(true);
    expect(card.layers.every((l) => typeof (l as { file?: unknown }).file === "string")).toBe(true);
  });

  it("beats.json follows the storyboard and notes fades and missing action", () => {
    const fadeShots = [{ ...shots[0]!, transition: "fade" as const }, shots[1]!, { id: "shot-z", title: "Ending", caption: "Bow.", durationS: 1, transition: "cut" as const }];
    const inp = build({ scene: input.scene, shots: fadeShots, assets: input.assets });
    const beats = beatsJson(inp, cardJson(inp, { id: "c", title: "t", triggerImage: "f.jpg" }));
    expect(beats.map((b) => [b.n, b.title, b.seconds])).toEqual([[1, shots[0]!.title, 2], [2, shots[1]!.title, 1.5], [3, "Ending", 1]]);
    expect(beats[0]!.notes).toMatch(/fades here/);
    expect(beats[2]!.notes).toMatch(/No action yet/);
    expect(beats[1]).not.toHaveProperty("notes");
    expect(beats[0]!.sound).toBe("none");
  });

  it("beats.json lists the layers by name, only those that play in each beat", () => {
    // Shot a runs 0-2 s and shot b 2-3.5 s; the song plays 0.5-1.5 s and the chime from 2.5 s to the end.
    const card = cardJson(input, { id: "c", title: "t", triggerImage: "f.jpg", audio: [{ file: "song.m4a", loop: false, start: 0.5, end: 1.5 }, { file: "chime.m4a", loop: false, start: 2.5 }] });
    const beats = beatsJson(input, card);
    expect(beats.map((b) => b.layers)).toEqual([["stage.usdz", "song.m4a"], ["stage.usdz", "chime.m4a"]]);
    expect(beats.map((b) => b.sound)).toEqual(["song.m4a", "chime.m4a"]);
    for (const b of beats) for (const l of b.layers) expect(typeof l).toBe("string");
  });

  it("continuity.json counts by severity and refuses results from another revision", () => {
    const report = check(input);
    const c = continuityJson(input, report);
    expect(c.revision).toBe(input.revision);
    expect(c.counts.unverified).toBe(report.issues.length);
    const moved = build({ scene: input.scene, shots: [shots[1]!, shots[0]!], assets: input.assets });
    expect(() => continuityJson(moved, report)).toThrow(/belongs to another version/);
    // A clean report still names its revision, so it is refused for another one too.
    const clean = { revision: input.revision, issues: [] };
    expect(() => continuityJson(moved, clean)).toThrow(/belongs to another version/);
  });
});

describe("beats cover the whole exported show (15)", () => {
  const c = cleanScene();
  const shots = [{ ...c.shots[0]!, durationS: 2.05 }, { ...c.shots[1]!, durationS: 4.05 }];
  const input = build({ scene: c.scene, shots, assets: c.profiles });

  it("extends the last beat to the whole-frame duration, so the seconds add up to the card", () => {
    const card = cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg" });
    expect(card.duration).toBe(6.125);
    const beats = beatsJson(input, card);
    expect(beats.map((b) => b.seconds)).toEqual([2.05, 4.075]);
    expect(beats.reduce((s, b) => s + b.seconds, 0)).toBeCloseTo(card.duration, 9);
  });

  it("puts a sound that starts after the storyboard ends, but inside the show, in the last beat", () => {
    const card = cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg", audio: [{ file: "late.m4a", loop: false, start: 6.11 }] });
    expect(beatsJson(input, card).at(-1)!.layers).toContain("late.m4a");
  });

  it("refuses a sound outside the show", () => {
    for (const start of [6.125, 6.2, -0.5, Number.NaN]) {
      expect(() => cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg", audio: [{ file: "x.m4a", loop: false, start }] }), String(start)).toThrow(/outside/);
    }
    expect(() => cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg", audio: [{ file: "x.m4a", loop: false, start: 1, end: 1 }] })).toThrow(/not after/);
  });
});

describe("beats and card share their boundaries (K)", () => {
  const c = cleanScene();
  const shots = [{ ...c.shots[0]!, durationS: 1.0004 }, { ...c.shots[1]!, durationS: 1.04 }];
  const input = build({ scene: c.scene, shots, assets: c.profiles });

  it("adds the beats up to the card's duration exactly, the last beat at full precision", () => {
    const card = cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg" });
    expect(card.duration).toBeCloseTo(49 / 24, 12);
    const beats = beatsJson(input, card);
    expect(beats[0]!.seconds).toBe(1);
    expect(Math.abs(beats.reduce((s, b) => s + b.seconds, 0) - card.duration)).toBeLessThan(1e-12);
  });

  it("puts a sound in the beat its times fall in by the beats' own seconds", () => {
    const card = cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg", audio: [{ file: "tick.m4a", loop: false, start: 1.0001, end: 1.0003 }] });
    const beats = beatsJson(input, card);
    expect(beats.map((b) => b.layers.includes("tick.m4a"))).toEqual([false, true]);
  });

  it("refuses a sound that ends after the show (decision: refuse, never clip silently)", () => {
    const card = cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg" });
    expect(() => cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg", audio: [{ file: "long.m4a", loop: false, start: 0, end: card.duration + 0.01 }] })).toThrow(/after the .* show ends/);
    expect(cardJson(input, { id: "c", title: "T", triggerImage: "front.jpg", audio: [{ file: "fits.m4a", loop: false, start: 0, end: card.duration }] }).layers).toHaveLength(2);
  });
});

describe("clip moves need their motion at export (D)", () => {
  it("stops with missing-motion when a clip in an active shot has no samples, before Blender runs", async () => {
    const { input, fig, cup } = clipScene(false);
    const assets = { [fig.profile.digest]: fig.bytes, [cup.profile.digest]: cup.bytes };
    const p = planExport(input, assets);
    expect(p.ok).toBe(false);
    if (!p.ok) {
      expect(p.reason).toBe("missing-motion");
      expect(p.message).toMatch(/Fig plays the clip "raise" in "Fig raises the cup"/);
    }
    const r = await exportStage(input, assets, { assetsTrusted: true, blenderPath: "/usr/bin/false" });
    expect(r).toMatchObject({ status: "failed", reason: "missing-motion" });
  });
  it("plans the same scene when the motion is supplied", () => {
    const { input, fig, cup } = clipScene(true);
    expect(planExport(input, { [fig.profile.digest]: fig.bytes, [cup.profile.digest]: cup.bytes }).ok).toBe(true);
  });
});

describe("a model checked with larger intake limits (small item)", () => {
  it("is refused at export with the limit it is over, not as a changed description", async () => {
    // 5000 empty nodes: within an owner's raised node limit at intake, over the 4096 the export reads with.
    const big = editGlbJson(makePropGlb([0.4, 0.4, 0.4], [0.2, 0.4, 0.9], false), (j) => {
      j.nodes = [...(j.nodes as unknown[]), ...Array.from({ length: 5000 }, (_, i) => ({ name: `spare${i}` }))];
    });
    const intake = inspectGlb(big, { maxNodes: 10_000 });
    if (!intake.ok) throw new Error(intake.errors.join("; "));
    expect(inspectGlb(big).ok).toBe(false);
    const assets = { ...proofAssets(), cake: { bytes: big, profile: intake.profile } };
    const { input } = proofScene(assets);
    const p = planExport(input, Object.fromEntries(Object.values(assets).map((a) => [a.profile.digest, a.bytes])));
    expect(p).toMatchObject({ ok: false, reason: "asset-mismatch", message: expect.stringMatching(/The model for the cake is over the limits the export reads models with \(the GLB has 5001 nodes, over the 4096 limit\)/) });
  });
});
