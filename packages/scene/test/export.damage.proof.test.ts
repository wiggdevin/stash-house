// Real Blender and real OpenUSD: one good package, then the same package damaged in one way at a time, the way earlier
// exports went wrong or a player would. The read-back refuses each, naming what is wrong; the good one passes.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exportStage, readBackUsdz, readbackQuery, resolveTools, verifyReadback, type ExportResult, type ReadbackQuery } from "../src/export/index.ts";
import { inspectGlb } from "../src/glb/index.ts";
import type { AssetProfile, Beat, Member, SceneV1, Snapshot } from "../src/types.ts";
import { build, MAKE_ID } from "./fixtures/build.ts";
import { makeFigureGlb, makePropGlb } from "./fixtures/glb-writer.ts";
import { pose } from "./fixtures/proof.ts";

const KNOWN_BLENDER = ["/Applications/Blender.app/Contents/MacOS/Blender"];
const blenderPath = process.env.STASH_BLENDER_PATH ?? KNOWN_BLENDER.find(existsSync);
const tools = resolveTools({ blenderPath });
if (!tools.blender) console.warn("SKIPPED damaged-package proof: Blender not found (set STASH_BLENDER_PATH)");
const DAMAGE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "damage_usd.py");

type Model = { bytes: Uint8Array; profile: AssetProfile };
const load = (bytes: Uint8Array): Model => {
  const r = inspectGlb(bytes);
  if (!r.ok) throw new Error(r.errors.join("; "));
  return { bytes, profile: r.profile };
};

/**
 * One 2.5 s shot: a spinner turning slowly through half a turn (150 to -150 degrees, across 180), a cake that appears
 * between two frames (at 1.275 s, frame 30.6), and a figure walking.
 */
function damageStage(): { input: Snapshot; bytes: Record<string, Uint8Array> } {
  const spinner = load(makePropGlb([0.3, 0.1, 0.05], [0.95, 0.75, 0.1], true));
  const cake = load(makePropGlb([0.5, 0.3, 0.5], [0.9, 0.9, 0.85], false));
  const walker = load(makeFigureGlb({ rest: "arms-down", naming: "mixamo", rollDeg: 0, color: [0.3, 0.7, 0.4] }));
  const members: Record<string, Member> = {
    spinner: { name: "the spinner", role: "prop", source: { kind: "model", asset: { itemId: "item-spinner", digest: spinner.profile.digest } }, heightM: 0.02, initial: pose([-0.04, 0, 0], 150), shown: true },
    cake: { name: "the cake", role: "prop", source: { kind: "model", asset: { itemId: "item-cake", digest: cake.profile.digest } }, heightM: 0.02, initial: pose([0, 0, 0.04]), shown: false },
    walker: { name: "Walker", role: "character", source: { kind: "model", asset: { itemId: "item-walker", digest: walker.profile.digest } }, heightM: 0.06, initial: pose([0.04, 0, -0.03]), shown: true },
  };
  const beat: Beat = {
    needs: [{ from: 0, to: 1, kind: "visible", memberId: "walker" }, { from: 0.6, to: 1, kind: "visible", memberId: "cake" }],
    tracks: {
      spinner: { poses: [{ at: 1, ...pose([-0.04, 0, 0], -150) }] },
      cake: { visibility: [{ at: 0.51, shown: true }] },
      walker: { moves: [{ from: 0, to: 1, kind: "walk" }], poses: [{ at: 1, ...pose([0.04, 0, 0.02]) }] },
    },
    holds: [],
  };
  const scene: SceneV1 = {
    version: 1, storyboardMakeId: MAKE_ID(7), card: { widthM: 0.127, heightM: 0.178 },
    viewer: { distanceM: 0.45, elevationDeg: 35, azimuthDeg: 0, sweepDeg: 40, verticalFovDeg: 50, aspect: 0.6 },
    members, beats: { "shot-a": beat },
  };
  const all = [spinner, cake, walker];
  const input = build({
    scene, shots: [{ id: "shot-a", title: "It turns", caption: "It turns and a cake appears.", durationS: 2.5, transition: "cut" }],
    assets: Object.fromEntries(all.map((m) => [m.profile.digest, m.profile])),
  });
  return { input, bytes: Object.fromEntries(all.map((m) => [m.profile.digest, m.bytes])) };
}

describe.skipIf(!tools.blender)("export proof: a damaged package is refused, one kind of damage at a time", () => {
  const root = mkdtempSync(join(tmpdir(), "stash-scene-damage-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const { input, bytes } = damageStage();
  let good: Extract<ExportResult, { usdz: Uint8Array }>;
  let q: ReadbackQuery;
  beforeAll(async () => {
    const r = await exportStage(input, bytes, { assetsTrusted: true, blenderPath, timeoutMs: 240_000 });
    if (r.status === "needs-blender" || r.status === "failed") throw new Error(`${r.status}: ${r.message}`);
    good = r;
    q = readbackQuery(r.plan);
  }, 300_000);

  /** The problems the read-back finds in the good package damaged this way on this member. */
  const damaged = async (kind: string, member: string): Promise<string> => {
    const from = join(root, "good.usdz"), to = join(root, `${kind}.usdz`);
    writeFileSync(from, good.usdz);
    execFileSync(blenderPath!, ["-b", "--factory-startup", "--python-exit-code", "1", "--python", DAMAGE, "--", from, to, kind, good.plan.keys[member]!], { stdio: "pipe", timeout: 120_000 });
    const rb = await readBackUsdz(new Uint8Array(readFileSync(to)), q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    return verifyReadback(input, good.plan, q, rb.readback).join("\n");
  };

  it("passes the good package: turns as quaternions on one side, the cake shown between two frames at once", async () => {
    expect(q.frames.some((c) => !Number.isInteger(c))).toBe(true);
    expect(q.between!.length).toBeGreaterThan(q.frames.length / 2);
    const rb = await readBackUsdz(good.usdz, q, { assetsTrusted: true, blenderPath });
    if (!rb.ok) throw new Error(rb.message);
    const spin = rb.readback.members[good.plan.keys.spinner!]!;
    expect([spin.eulers, spin.flips]).toEqual([0, 0]);
    expect(verifyReadback(input, good.plan, q, rb.readback)).toEqual([]);
  }, 300_000);

  it("refuses turns written as angles, which a player joins the long way round across 180 degrees", async () => {
    const p = await damaged("euler", "spinner");
    expect(p).toMatch(/the spinner has 1 turn written as angles in the package/);
    expect(p).toMatch(/the spinner is turned \d+\.\d\d degrees between frames from the turn its frames join to/);
  }, 300_000);

  it("refuses a turn sample on the far side of the one before", async () => {
    // One sample turned over is on the far side of both its neighbours.
    expect(await damaged("flip", "spinner")).toMatch(/the spinner has 2 turns written on the far side of the one before in the package/);
  }, 300_000);

  it("refuses a joint's turn on the far side of the one before, read from the skeleton's whole array of turns", async () => {
    // The same check on a joint: one joint turned over at one sample, its neighbours on the near side.
    expect(await damaged("jointflip", "walker")).toMatch(/Walker has 2 turns written on the far side of the one before in the package/);
  }, 300_000);

  it("refuses a mesh a player would not draw where the stage shows the member", async () => {
    expect(await damaged("invisible", "walker")).toMatch(/Walker has meshes a player would not draw \(hidden, or not for rendering\) on \d+ frames where the stage shows it/);
  }, 300_000);

  it("refuses a member shown where the stage hides it", async () => {
    expect(await damaged("shown", "cake")).toMatch(/the cake is shown or hidden at the wrong time on \d+ frames/);
  }, 300_000);

  it("refuses a member stretched along one axis", async () => {
    expect(await damaged("uneven", "spinner")).toMatch(/the spinner is stretched more along one axis than another in the package on \d+ frames/);
  }, 300_000);

  it("refuses a member that grows into view between frames where the stage shows it at once", async () => {
    expect(await damaged("unheld", "cake")).toMatch(/the cake grows or shrinks between frames in the package where the stage shows or hides it at once/);
  }, 300_000);

  it("refuses a box with every copy of one corner moved onto its neighbour, which leaves the outline and every point in place", async () => {
    const p = await damaged("corner", "cake");
    expect(p).not.toMatch(/drawn points of the cake are up to/);
    expect(p).toMatch(/1 corners its own skinning draws have no drawn point of the cake within \d+\.\d\d mm in the package at frame \d+/);
  }, 300_000);

  it("refuses drawn points moved off the model's own skinning", async () => {
    expect(await damaged("points", "walker")).toMatch(/\d+ drawn points of Walker are up to \d+\.\d\d mm from where its own skinning puts them in the package at frame \d+/);
  }, 300_000);
});
