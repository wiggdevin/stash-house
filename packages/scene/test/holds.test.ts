// Holds, releases and handovers (B1, D3), the move rules (D7) and the promise that an accepted scene always evaluates.
import { describe, expect, it } from "vitest";
import { check } from "../src/check.ts";
import { bake, evaluate, timelineOf } from "../src/evaluate.ts";
import { dist, qangle } from "../src/math.ts";
import { buildSnapshot } from "../src/snapshot.ts";
import type { Snapshot } from "../src/types.ts";
import { build, refusal } from "./fixtures/build.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { clipScene } from "./fixtures/clip.ts";
import { pose } from "./fixtures/proof.ts";

const base = cleanScene();
const grip = { positionM: [0, 0, 0], rotation: [0, 0, 0, 1] };
const keyMember = { name: "the key", role: "prop", source: { kind: "model", asset: { itemId: "item-key", digest: base.assets.key.profile.digest } }, heightM: 0.02, initial: pose([-0.05, 0, 0.03]), shown: true };
const profiles = { ...base.profiles, [base.assets.key.profile.digest]: base.assets.key.profile };
const scene = (f: (s: any) => void) => { const s = structuredClone(base.scene) as any; s.members.key = keyMember; f(s); return s; };
const make = (f: (s: any) => void) => build({ scene: scene(f), shots: base.shots, assets: profiles });
const refuse = (f: (s: any) => void) => refusal({ scene: scene(f), shots: base.shots, assets: profiles }).join(" ");
const at = (input: Snapshot, shotId: string, u: number) => { const b = timelineOf(input).beats.find((x) => x.shotId === shotId)!; return b.startS + u * b.durationS; };
const deg = (a: readonly number[], b: readonly number[]) => (qangle(a as any, b as any) * 180) / Math.PI;

describe("release (B1, D3)", () => {
  // At 8c00bde the cake jumped 15.3 mm at the moment Ava let go.
  it("leaves the object exactly where the hand held it at the moment of release", () => {
    for (const walking of [false, true]) {
      const input = make((s) => {
        if (!walking) delete s.beats["shot-a"].tracks.ava.moves;
        s.beats["shot-a"].holds = [{ from: 0, to: 0.5, objectId: "cake", holderId: "ava", hand: "right", offset: grip }];
      });
      const t = at(input, "shot-a", 0.5);
      const held = evaluate(input, t, "out").members.cake!, free = evaluate(input, t).members.cake!;
      expect(held.heldBy).toBe("ava");
      expect(free.heldBy).toBeUndefined();
      expect(dist(held.world.positionM, free.world.positionM)).toBeLessThan(1e-9);
      expect(deg(held.world.rotation, free.world.rotation)).toBeLessThan(1e-6);
      // And it stays there while Ava walks on.
      expect(dist(evaluate(input, at(input, "shot-a", 0.9)).members.cake!.world.positionM, free.world.positionM)).toBeLessThan(1e-9);
    }
  });

  it("carries the released pose into the next shot", () => {
    const input = make((s) => { s.beats["shot-a"].holds = [{ from: 0, to: 1, objectId: "cake", holderId: "ava", hand: "right", offset: grip }]; });
    const end = evaluate(input, at(input, "shot-b", 0), "out").members.cake!, next = evaluate(input, at(input, "shot-b", 0)).members.cake!;
    expect(end.heldBy).toBe("ava");
    expect(dist(end.world.positionM, next.world.positionM)).toBeLessThan(1e-9);
    expect(deg(end.world.rotation, next.world.rotation)).toBeLessThan(1e-6);
  });

  it("hands over without moving or turning the object, the receiver's grip worked out from the giver's", () => {
    const turned = { positionM: [0, 0, 0], rotation: [Math.SQRT1_2, 0, 0, Math.SQRT1_2] };
    const input = make((s) => {
      // Ava carries the key in from the first shot, so it does not appear in her hand from nowhere.
      s.beats["shot-a"].holds = [{ from: 0, to: 1, objectId: "key", holderId: "ava", hand: "right", offset: turned }];
      s.beats["shot-b"].holds = [
        { from: 0, to: 0.5, objectId: "key", holderId: "ava", hand: "right", offset: turned },
        { from: 0.5, to: 1, objectId: "key", holderId: "bo", hand: "left" },
      ];
      s.beats["shot-b"].tracks.ava = { moves: [{ from: 0, to: 0.6, kind: "reach", hand: "right", targetId: "bo" }] };
      s.beats["shot-b"].tracks.bo.moves.push({ from: 0, to: 1, kind: "reach", hand: "left", targetId: "ava" });
    });
    const t = at(input, "shot-b", 0.5);
    const a = evaluate(input, t, "out").members.key!, b = evaluate(input, t).members.key!;
    expect([a.heldBy, b.heldBy]).toEqual(["ava", "bo"]);
    expect(dist(a.world.positionM, b.world.positionM)).toBeLessThan(1e-9);
    expect(deg(a.world.rotation, b.world.rotation)).toBeLessThan(1e-6);
    // After the switch the key follows Bo's hand rigidly.
    const later = evaluate(input, at(input, "shot-b", 0.8));
    expect(later.members.key!.heldBy).toBe("bo");
    expect(check(input).issues.filter((i) => i.rule === "handover" || i.rule === "teleport")).toEqual([]);
  });

  it("refuses a handover to the same holder, and a hold without a grip that takes from no one", () => {
    expect(refuse((s) => { s.beats["shot-a"].holds = [
      { from: 0, to: 0.5, objectId: "cake", holderId: "ava", hand: "right", offset: grip },
      { from: 0.5, to: 1, objectId: "cake", holderId: "ava", hand: "left", offset: grip },
    ]; })).toMatch(/would hand "cake" to itself/);
    expect(refuse((s) => { s.beats["shot-a"].holds = [{ from: 0, to: 1, objectId: "cake", holderId: "ava", hand: "right" }]; })).toMatch(/needs an offset/);
  });
});

describe("who waits for whom (B1, D3)", () => {
  // At 8c00bde this parsed, then bake threw "evaluation cycle".
  it("refuses reaching for the thing you hold", () => {
    expect(refuse((s) => {
      delete s.beats["shot-a"].tracks.ava.moves;
      s.beats["shot-a"].holds = [{ from: 0, to: 0.5, objectId: "cake", holderId: "ava", hand: "right", offset: grip }];
      s.beats["shot-a"].tracks.ava.moves = [{ from: 0, to: 1, kind: "reach", hand: "left", targetId: "cake" }];
    })).toMatch(/cannot reach for "cake" while holding it/);
  });

  it("refuses two members each reaching for what the other holds", () => {
    expect(refuse((s) => {
      s.beats["shot-b"].holds = [
        { from: 0, to: 1, objectId: "cake", holderId: "ava", hand: "right", offset: grip },
        { from: 0, to: 1, objectId: "key", holderId: "bo", hand: "right", offset: grip },
      ];
      s.beats["shot-b"].tracks.ava = { moves: [{ from: 0.2, to: 0.6, kind: "reach", hand: "left", targetId: "key" }] };
      s.beats["shot-b"].tracks.bo = { moves: [{ from: 0.4, to: 0.8, kind: "reach", hand: "left", targetId: "cake" }] };
    })).toMatch(/"ava" waits for "bo" waits for "ava" at 0\.4/);
  });

  it("accepts the same reaches when they do not overlap in time, and plays them", () => {
    const input = make((s) => {
      s.beats["shot-b"].holds = [
        { from: 0, to: 1, objectId: "cake", holderId: "ava", hand: "right", offset: grip },
        { from: 0, to: 1, objectId: "key", holderId: "bo", hand: "right", offset: grip },
      ];
      s.beats["shot-b"].tracks.ava = { moves: [{ from: 0.1, to: 0.4, kind: "reach", hand: "left", targetId: "key" }] };
      s.beats["shot-b"].tracks.bo = { moves: [{ from: 0.4, to: 0.8, kind: "reach", hand: "left", targetId: "cake" }] };
    });
    expect(() => bake(input)).not.toThrow();
  });
});

describe("one base move and one overlay per hand (D7)", () => {
  it("refuses overlapping base moves and two overlays on one hand", () => {
    expect(refuse((s) => { s.beats["shot-a"].tracks.ava.moves.push({ from: 0.5, to: 1, kind: "idle" }); })).toMatch(/the walk and the idle overlap/);
    expect(refuse((s) => { s.beats["shot-b"].tracks.bo.moves.push({ from: 0.5, to: 1, kind: "reach", hand: "right", targetId: "ava" }); })).toMatch(/with the right hand overlap/);
  });

  it("accepts a walk with a wave on one hand and a reach on the other, and touching moves", () => {
    const input = make((s) => {
      s.beats["shot-a"].tracks.ava.moves.push({ from: 0.2, to: 0.8, kind: "wave", hand: "left" }, { from: 0.2, to: 0.8, kind: "reach", hand: "right", targetId: "bo" });
      s.beats["shot-b"].tracks.bo.moves.push({ from: 0.9, to: 1, kind: "wave", hand: "right" });
    });
    expect(() => bake(input)).not.toThrow();
  });

  it("an unavailable clip never stops a usable overlay", () => {
    const { scene: cs, shots, assets } = clipScene(false);
    const withWave = structuredClone(cs) as any;
    withWave.beats["shot-sway"].tracks.fig.moves.push({ from: 0.2, to: 0.8, kind: "wave", hand: "left" });
    const a = build({ scene: cs, shots, assets }), b = build({ scene: withWave, shots, assets });
    const t = at(a, "shot-sway", 0.5);
    expect(dist(evaluate(a, t).members.fig!.hands!.left.positionM, evaluate(b, t).members.fig!.hands!.left.positionM)).toBeGreaterThan(0.005);
  });
});

// Seeded so a failure is reproducible: random holds, handovers, reaches, waves, walks and keys on the clean scene.
function rng(seed: number) { return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

describe("every accepted scene evaluates (D3)", () => {
  it("never throws at any frame, on either side of any edge, nor in check, over 150 random scenes", () => {
    const r = rng(20261222);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const span = () => { const a = Math.round(r() * 10) / 10, b = Math.round(r() * 10) / 10; return a === b ? { from: Math.min(a, 0.9), to: Math.min(a, 0.9) + 0.1 } : { from: Math.min(a, b), to: Math.max(a, b) }; };
    let accepted = 0, refused = 0;
    for (let n = 0; n < 150; n++) {
      const s = scene((x) => {
        for (const shotId of ["shot-a", "shot-b"]) {
          const beat = x.beats[shotId];
          beat.holds = [];
          beat.tracks = {};
          for (const who of ["ava", "bo"]) {
            const moves: any[] = [];
            if (r() < 0.5) moves.push({ ...span(), kind: pick(["walk", "idle"]) });
            for (const hand of ["left", "right"]) if (r() < 0.5) moves.push(r() < 0.5 ? { ...span(), kind: "wave", hand } : { ...span(), kind: "reach", hand, targetId: pick(["ava", "bo", "cake", "key"]) });
            beat.tracks[who] = { moves, ...(r() < 0.5 ? { poses: [{ at: pick([0, 0.3, 0.5, 1]), ...pose([r() * 0.1 - 0.05, 0, r() * 0.06 - 0.03], r() * 360) }] } : {}) };
          }
          for (const obj of ["cake", "key"]) {
            if (r() < 0.3) continue;
            const cut = pick([0.3, 0.5, 0.7]), first = pick(["ava", "bo"]);
            beat.holds.push({ from: 0, to: cut, objectId: obj, holderId: first, hand: pick(["left", "right"]), offset: grip });
            if (r() < 0.6) beat.holds.push({ from: cut, to: 1, objectId: obj, holderId: first === "ava" ? "bo" : "ava", hand: pick(["left", "right"]), ...(r() < 0.5 ? {} : { offset: grip }) });
          }
        }
      });
      const b = buildSnapshot({ scene: s, shots: base.shots, assets: profiles });
      if (!b.ok) { refused++; continue; }
      accepted++;
      const input = b.snapshot;
      expect(() => bake(input)).not.toThrow();
      const edges = timelineOf(input).beats.flatMap((x) => [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1].map((u) => x.startS + u * x.durationS));
      for (const t of edges) for (const side of ["in", "out"] as const) {
        const f = evaluate(input, t, side);
        for (const m of Object.values(f.members)) expect(m.world.positionM.every(Number.isFinite)).toBe(true);
      }
      if (n % 10 === 0) expect(() => check(input)).not.toThrow();
    }
    console.log(`fuzz: ${accepted} accepted and evaluated, ${refused} refused`);
    expect(accepted).toBeGreaterThan(30);
  }, 120_000);
});
