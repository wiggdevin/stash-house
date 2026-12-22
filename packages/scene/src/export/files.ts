// Card files for the target player, plus our own continuity report. Pure: objects in, objects out.
// card.json and beats.json follow the player's shapes (no version field); positions are in card widths.
import { timelineOf } from "../evaluate.ts";
import { FPS, sampleTimes } from "../timeline.ts";
import type { Id, SceneInput, SceneIssue } from "../types.ts";

export type CardLayer =
  | { kind: "model"; src: string; position: [number, number, number]; fit: false; loop: false }
  | { kind: "audio"; src: string; loop: boolean };

export type CardJson = {
  id: Id;
  title: string;
  trigger: { image: string; widthMeters: number };
  /** Seconds, the exported show's length (whole frames, rounded up). */
  duration: number;
  layers: CardLayer[];
};

export type BeatJson = {
  n: number;
  title: string;
  /** Seconds this beat lasts. */
  seconds: number;
  /** Layers playing during the beat, by index into card.json layers. */
  layers: number[];
  action: string;
  sound: string;
  notes?: string;
};

export type ContinuityJson = {
  revision: string;
  counts: { error: number; warning: number; info: number; unverified: number };
  issues: SceneIssue[];
};

export type CardFileOptions = { id: Id; title: string; triggerImage: string; modelFile?: string; audio?: { src: string; loop: boolean }[] };

/** The exported show's length: its last time code over 24 fps, from the same samples the bake uses, so the player
 *  never cuts the final pose short. */
export const exportedDuration = (totalS: number): number => (sampleTimes(totalS).length - 1) / FPS;

export function cardJson(input: SceneInput, o: CardFileOptions): CardJson {
  const tl = timelineOf(input);
  const layers: CardLayer[] = [
    // The show is staged in metres around the card centre, so the model layer sits at the centre unscaled.
    { kind: "model", src: o.modelFile ?? "stage.usdz", position: [0, 0, 0], fit: false, loop: false },
    ...(o.audio ?? []).map((a) => ({ kind: "audio" as const, src: a.src, loop: a.loop })),
  ];
  return { id: o.id, title: o.title, trigger: { image: o.triggerImage, widthMeters: input.scene.card.widthM }, duration: exportedDuration(tl.totalS), layers };
}

export function beatsJson(input: SceneInput, card: CardJson): BeatJson[] {
  const tl = timelineOf(input);
  const shots = new Map(input.shots.map((s) => [s.id, s]));
  return tl.beats.map((b) => {
    const shot = shots.get(b.shotId)!;
    const needs = (b.beat?.needs ?? []).length;
    const notes = [shot.transition === "fade" ? "The storyboard fades here; AR plays it as a cut." : "", b.beat ? "" : "No action yet; poses carry over.", needs ? "" : "No written needs."].filter(Boolean).join(" ");
    return {
      n: b.index + 1,
      title: b.title,
      seconds: Math.round(b.durationS * 1000) / 1000,
      layers: card.layers.map((_, i) => i),
      action: shot.caption,
      sound: card.layers.some((l) => l.kind === "audio") ? "audio layer" : "none",
      ...(notes ? { notes } : {}),
    };
  });
}

export function continuityJson(input: SceneInput, issues: readonly SceneIssue[]): ContinuityJson {
  const stale = issues.filter((i) => i.revision !== input.revision);
  if (stale.length) throw new Error("continuity results belong to another revision of the scene; check again first");
  return {
    revision: input.revision,
    counts: {
      error: issues.filter((i) => i.severity === "error").length,
      warning: issues.filter((i) => i.severity === "warning").length,
      info: issues.filter((i) => i.severity === "info").length,
      unverified: issues.filter((i) => i.confidence === "unverified").length,
    },
    issues: [...issues],
  };
}
