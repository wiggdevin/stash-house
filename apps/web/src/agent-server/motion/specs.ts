/** The way between the store and the engine: reading a stored spec back, and making a checked one ready to be stored. */
import { MotionRunError, type MotionDraft } from "@stash/data";
import { applyMotionEdit, motionAssets, validateMotionSpec, type MotionIssue } from "@stash/maker/motion-studio";
import { MotionStudioSpecSchema, UPLOAD_PATH_PATTERN, type MotionStudioEdit, type MotionStudioSpec, type StoreScope } from "@stash/schema";
import type { z } from "zod";
import { signedMediaUrl } from "@/lib/auth/signed-media";
import { originalFootage } from "./footage";
import { cutOffNotes } from "./placed";

/** A spec as it was stored: the same JSON, key order included. */
export function readSpec(json: string, revision: number): MotionStudioSpec {
  let value: unknown = null;
  try { value = JSON.parse(json); } catch { /* refused below */ }
  if (!MotionStudioSpecSchema.safeParse(value).success) throw new MotionRunError("unreadable", `Revision ${revision} was stored in a format this version of the Motion Studio cannot read. Nothing was changed.`);
  return value as MotionStudioSpec;
}

/** Messages for a model, whole ones only: a half message, or a count that is not said, would send it off in the wrong direction. */
export function listProblems(intro: string, messages: readonly string[], maxBytes: number): string {
  const lines: string[] = [], more = (n: number) => `\n- and ${n} more`, size = (t: string) => Buffer.byteLength(t);
  let used = size(intro) + size(more(messages.length));
  for (const m of new Set(messages)) {
    const line = `\n- ${m}`;
    if (used + size(line) > maxBytes) break;
    used += size(line); lines.push(line);
  }
  const left = new Set(messages).size - lines.length;
  return intro + lines.join("") + (left ? more(left) : "");
}

type Issue = z.core.$ZodIssue;
/** What is wrong with a patch or an edit before the engine sees it, one line for each place. */
export function issueLines(issues: readonly Issue[], what: string, base: PropertyKey[] = []): string[] {
  return issues.flatMap((i) => {
    const path = [...base, ...i.path], at = path.map(String).join(".") || what;
    if ((i.code === "invalid_key" || i.code === "invalid_element") && i.issues.length) return issueLines(i.issues, what, path);
    return [i.code === "unrecognized_keys" ? `${at}: ${i.keys.map((k) => `"${k}"`).join(", ")} ${i.keys.length === 1 ? "is not a field here; remove it" : "are not fields here; remove them"}` : `${at}: ${i.message}`];
  });
}

const KINDS: Partial<Record<string, RegExp>> = { image: /\.(?:jpe?g|png|webp|gif|avif)$/, video: /\.(?:mp4|webm)$/ };
/** The uploads a spec shows. Only files this workspace uploaded may be in one: the store checks that they are there when it writes. */
export function uploadsIn(spec: MotionStudioSpec): { path: string; label: string }[] {
  return motionAssets(spec).map(({ kind, media, label }) => {
    const no = (why: string): never => { throw new MotionRunError("media", `"${label}": ${why}`); };
    if (media.root !== "store" || !UPLOAD_PATH_PATTERN.test(media.path)) return no("media must be a file uploaded to this workspace, not an address or a library file. Upload it first, or set media to null.");
    const fits = KINDS[kind];
    if (!fits) return no(`${kind === "font" ? "font files" : "sound files"} cannot be uploaded yet, so a spec cannot hold one.`);
    if (!fits.test(media.path)) return no(kind === "video" ? "a video slot takes an MP4 or WebM file." : "an image slot takes a JPEG, PNG, WebP, GIF or AVIF file.");
    return { path: media.path, label };
  });
}
export function draftOf(spec: MotionStudioSpec, warnings: readonly string[]): MotionDraft {
  return { specJson: JSON.stringify(spec), warnings: [...new Set(warnings)], uploads: uploadsIn(spec), originalFootage: originalFootage(spec) };
}
const words = (issues: readonly MotionIssue[]) => issues.map((i) => i.message);

export type Checked = { ok: true; spec: MotionStudioSpec; draft: MotionDraft } | { ok: false; problems: string[] };
export function checkSpec(input: unknown): Checked {
  const checked = validateMotionSpec(input);
  return checked.ok ? { ok: true, spec: checked.spec, draft: draftOf(checked.spec, words(checked.warnings)) } : { ok: false, problems: words(checked.errors) };
}
/** The engine keeps an edit inside its parts, and checks the whole result. */
export function checkEdit(base: MotionStudioSpec, edit: MotionStudioEdit): Checked {
  const done = applyMotionEdit(base, edit);
  return done.ok ? { ok: true, spec: done.spec, draft: draftOf(done.spec, [...words(done.warnings), ...(edit.op === "offset" ? cutOffNotes(base, done.spec) : [])]) } : { ok: false, problems: done.error.split("\n") };
}

/** The slots that want a picture or footage out of the video. An original piece may have none. */
export const takenFromVideo = (spec: MotionStudioSpec): string[] =>
  spec.slots.flatMap((s) => (s.kind !== "text" && s.kind !== "audio" && s.provenance.from === "reference" ? [`slot "${s.id}" asks for a picture out of the video, which an original piece never takes; send it with media null and provenance {"from":"user"}`] : []));

/** Where the preview frame loads each file from, by the asset keys of the engine. The frame has no login, so the addresses are signed. */
export const mediaUrls = (spec: MotionStudioSpec, scope: StoreScope, expires: number): Record<string, string> =>
  Object.fromEntries(motionAssets(spec).flatMap((a) => (a.media.root === "store" ? [[a.key, signedMediaUrl(scope, a.media.path, expires)]] : [])));
