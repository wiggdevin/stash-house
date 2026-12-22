import { describe, expect, it } from "vitest";
import { LIMITS, parseScene, sceneBytes } from "../src/schema.ts";
import { makeInput } from "../src/revision.ts";
import { cleanScene } from "./fixtures/clean.ts";
import { pose } from "./fixtures/proof.ts";

const { scene, shots, input } = cleanScene();
const clone = () => structuredClone(scene) as any;

describe("SceneV1 schema", () => {
  it("accepts the clean scene and round-trips it", () => {
    const r = parseScene(JSON.parse(JSON.stringify(scene)));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(JSON.stringify(r.scene)).toBe(JSON.stringify(scene)); // -0 becomes 0 in JSON
    // A scene reloaded from storage keeps its revision, so a reload never looks like a conflicting edit.
    expect(makeInput(r.scene, shots, input.assets).revision).toBe(input.revision);
  });
  it("gives readable errors with a path", () => {
    const s = clone();
    s.members.ava.initial.rotation = [0, 0, 0, 2];
    s.members.bo.heightM = 50;
    s.beats["shot-a"].tracks.ghost = { poses: [] };
    s.members.sign.source.color = "yellow";
    const r = parseScene(s);
    expect(r.ok).toBe(false);
    const text = !r.ok ? r.errors.join("\n") : "";
    expect(text).toMatch(/members\.ava\.initial\.rotation/);
    expect(text).toMatch(/members\.bo\.heightM/);
    expect(text).toMatch(/members\.sign\.source\.color/);
  });
  it("refuses unknown fields, unknown members and keys out of order", () => {
    const s1 = clone(); s1.extra = 1;
    expect(parseScene(s1).ok).toBe(false);
    const s2 = clone(); s2.beats["shot-a"].tracks.ghost = { moves: [{ from: 0, to: 1, kind: "idle" }] };
    const r2 = parseScene(s2);
    expect(!r2.ok && r2.errors.join()).toMatch(/no member "ghost"/);
    const s3 = clone(); s3.beats["shot-b"].tracks.bo = { poses: [{ at: 0.6, ...pose([0, 0, 0]) }, { at: 0.2, ...pose([0, 0, 0]) }] };
    expect(parseScene(s3).ok).toBe(false);
  });
  it("enforces the member, key and text caps", () => {
    const s = clone();
    for (let i = 0; i < LIMITS.members + 1; i++) s.members[`m${i}`] = { ...s.members.cake, name: `m${i}` };
    expect(parseScene(s).ok).toBe(false);
    const t = clone(); t.members.sign.source.text = "x".repeat(LIMITS.textChars + 1);
    expect(parseScene(t).ok).toBe(false);
    const k = clone(); k.beats["shot-b"].tracks.bo = { poses: Array.from({ length: LIMITS.keysPerTrack + 1 }, (_, i) => ({ at: i / 100, ...pose([0, 0, 0]) })) };
    expect(parseScene(k).ok).toBe(false);
  });
  it("enforces the 200 KB authoring budget on the serialized scene", () => {
    const s = clone();
    const keys = Array.from({ length: 40 }, (_, i) => ({ at: i / 40, ...pose([0.0123456789, 0, -0.0123456789], 12.3456789) }));
    for (let b = 0; b < 60; b++) s.beats[`shot-${b}`] = { needs: [], holds: [], tracks: { ava: { poses: keys }, bo: { poses: keys } } };
    expect(sceneBytes(s)).toBeGreaterThan(LIMITS.serializedBytes);
    const r = parseScene(s);
    expect(!r.ok && r.errors.join()).toMatch(/200000 byte limit/);
    expect(sceneBytes(scene)).toBeLessThan(5000);
  });
});
