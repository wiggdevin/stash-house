// The revision is a content fingerprint of everything evaluation depends on: the authored scene, the ordered shot
// snapshot, the asset profiles and clip samples the scene uses, and the evaluator profile. Equal inputs agree on it.
import { EVAL_PROFILE } from "./evaluate.ts";
import { hashJson } from "./hash.ts";
import type { AssetMotion, AssetProfile, SceneInput, SceneV1, ShotInput } from "./types.ts";

export function usedDigests(scene: SceneV1): string[] {
  const out = new Set<string>();
  for (const m of Object.values(scene.members)) if (m.source.kind === "model" || m.source.kind === "picture") out.add(m.source.asset.digest);
  if (scene.card.art) out.add(scene.card.art.digest);
  return [...out].sort();
}

// Clip samples can be large and are immutable inputs: hash each object once.
const motionHashes = new WeakMap<AssetMotion, string>();
const motionHash = (m: AssetMotion): string => {
  let h = motionHashes.get(m);
  if (!h) { h = hashJson(m); motionHashes.set(m, h); }
  return h;
};

export function fingerprint(scene: SceneV1, shots: readonly ShotInput[], assets: Readonly<Record<string, AssetProfile>>, motion: Readonly<Record<string, AssetMotion>> = {}): string {
  const used: Record<string, AssetProfile | null> = {};
  const clips: Record<string, string | null> = {};
  for (const d of usedDigests(scene)) {
    used[d] = assets[d] ?? null;
    clips[d] = motion[d] ? motionHash(motion[d]) : null;
  }
  return hashJson({ profile: EVAL_PROFILE, scene, shots: shots.map((s) => ({ id: s.id, title: s.title, caption: s.caption, durationS: s.durationS, transition: s.transition })), assets: used, motion: clips });
}

/** Build an evaluation input with its revision filled in. */
export function makeInput(scene: SceneV1, shots: readonly ShotInput[], assets: Readonly<Record<string, AssetProfile>> = {}, motion: Readonly<Record<string, AssetMotion>> = {}): SceneInput {
  return { scene, shots, assets, motion, revision: fingerprint(scene, shots, assets, motion) };
}
