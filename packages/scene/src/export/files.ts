// Card files for the target player, plus our own continuity report. Pure: objects in, objects out.
// card.json and beats.json follow the player's shapes (no version field); positions are in card widths.
import { timelineOf } from "../evaluate.ts";
import { FPS, sampleTimes } from "../timeline.ts";
import type { CheckReport, Id, SceneIssue, Snapshot } from "../types.ts";

/**
 * The player's layer fields, all of them. card.json layers use only these; a test holds the files to this list.
 * Layers name their file with `file`.
 */
export const PLAYER_LAYER_FIELDS = ["kind", "file", "preset", "placement", "start", "end", "fadeIn", "fadeOut", "position", "to", "rate", "travel", "fit", "turn", "scale", "depth", "loop", "volume", "muted"] as const;

export type CardLayer =
  | { kind: "model"; file: string; position: [number, number, number]; fit: false; loop: false }
  /** start and end in show seconds; left out, the sound plays from the start to the end of the show. */
  | { kind: "audio"; file: string; loop: boolean; start?: number; end?: number; volume?: number };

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
  /** Names of the layers that play or appear during the beat: each layer's file name, as in card.json. */
  layers: string[];
  action: string;
  sound: string;
  notes?: string;
};

export type ContinuityJson = {
  revision: string;
  counts: { error: number; warning: number; info: number; unverified: number };
  issues: SceneIssue[];
};

export type CardAudio = { file: string; loop: boolean; start?: number; end?: number; volume?: number };
export type CardFileOptions = { id: Id; title: string; triggerImage: string; modelFile?: string; audio?: CardAudio[] };

/** The exported show's length: its last time code over 24 fps, from the same samples the bake uses, so the player
 *  never cuts the final pose short. */
export const exportedDuration = (totalS: number): number => (sampleTimes(totalS).length - 1) / FPS;

/**
 * Throws when a sound would start outside the exported show (before 0 or at or after its end) or end before it
 * starts: such a sound is in no beat, so the card and the beats would disagree.
 */
export function cardJson(input: Snapshot, o: CardFileOptions): CardJson {
  const tl = timelineOf(input);
  const duration = exportedDuration(tl.totalS);
  for (const a of o.audio ?? []) {
    const start = a.start ?? 0;
    if (!Number.isFinite(start) || start < 0 || start >= duration) throw new Error(`the sound ${a.file} starts at ${start} s, outside the ${duration} s show`);
    if (a.end !== undefined && !(Number.isFinite(a.end) && a.end > start)) throw new Error(`the sound ${a.file} ends at ${a.end} s, not after it starts`);
  }
  const layers: CardLayer[] = [
    // The show is staged in metres around the card centre, so the model layer sits at the centre unscaled.
    { kind: "model", file: o.modelFile ?? "stage.usdz", position: [0, 0, 0], fit: false, loop: false },
    ...(o.audio ?? []).map((a): CardLayer => ({ kind: "audio", file: a.file, loop: a.loop, ...(a.start !== undefined ? { start: a.start } : {}), ...(a.end !== undefined ? { end: a.end } : {}), ...(a.volume !== undefined ? { volume: a.volume } : {}) })),
  ];
  return { id: o.id, title: o.title, trigger: { image: o.triggerImage, widthMeters: input.scene.card.widthM }, duration, layers };
}

/** A layer plays during a beat when their times overlap (both half-open). The model layer plays throughout. */
function playsIn(l: CardLayer, startS: number, endS: number, showEnd: number): boolean {
  if (l.kind === "model") return true;
  const a = l.start ?? 0, b = l.end ?? showEnd;
  return a < endS && startS < b;
}

/**
 * One entry per beat. The exported show ends on a whole frame, a little after the storyboard's own end, so the last
 * beat runs to the end of the exported show: the beats' seconds add up to the card's duration and every sound in the
 * card plays in some beat.
 */
export function beatsJson(input: Snapshot, card: CardJson): BeatJson[] {
  const tl = timelineOf(input);
  const shots = new Map(input.shots.map((s) => [s.id, s]));
  const ms = (x: number) => Math.round(x * 1000) / 1000;
  const last = tl.beats.length - 1;
  const before = tl.beats.slice(0, last).reduce((sum, b) => sum + ms(b.durationS), 0);
  return tl.beats.map((b) => {
    const endS = b.index === last ? card.duration : b.endS;
    const shot = shots.get(b.shotId)!;
    const needs = (b.beat?.needs ?? []).length;
    const notes = [shot.transition === "fade" ? "The storyboard fades here; AR plays it as a cut." : "", b.beat ? "" : "No action yet; poses carry over.", needs ? "" : "No written requirements."].filter(Boolean).join(" ");
    const playing = card.layers.filter((l) => playsIn(l, b.startS, endS, card.duration));
    const sounds = playing.filter((l) => l.kind === "audio").map((l) => l.file);
    return {
      n: b.index + 1,
      title: b.title,
      seconds: b.index === last ? ms(card.duration - before) : ms(b.durationS),
      layers: playing.map((l) => l.file),
      action: shot.caption,
      sound: sounds.length ? sounds.join(", ") : "none",
      ...(notes ? { notes } : {}),
    };
  });
}

/** The continuity report shipped beside the package. Refuses a report made for another revision. */
export function continuityJson(input: Snapshot, report: CheckReport): ContinuityJson {
  if (report.revision !== input.revision || report.issues.some((i) => i.revision !== input.revision)) throw new Error("this continuity report belongs to another version of the stage; check again first");
  const issues = report.issues;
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
