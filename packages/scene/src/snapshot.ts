// The one constructor of an evaluation snapshot. It validates and normalises the scene, validates the shot snapshot,
// resolves the asset profiles and motion the scene uses, checks the motion, computes the revision and freezes a
// private deep copy. evaluate, check and export accept only its result.
import { z } from "zod";
import { checkMotion, checkProfile, deepFreeze } from "./assets.ts";
import { normalizeInput, normalizeJson } from "./hash.ts";
import { fingerprint, usedDigests } from "./revision.ts";
import { EXTERNAL_IDS, LIMITS, parseScene, reservedKeyPath, ShotId } from "./schema.ts";
import { buildTimeline } from "./timeline.ts";
import type { AssetMotion, AssetProfile, ShotInput, Snapshot } from "./types.ts";

export type SnapshotSource = {
  /** The stored scene, as parsed JSON. */
  scene: unknown;
  /** The storyboard's ordered shots. */
  shots: unknown;
  /** Asset profiles by digest, from GLB intake. Extra entries are ignored. */
  assets?: Readonly<Record<string, AssetProfile>>;
  /** Clip samples by digest, from GLB intake. Extra entries are ignored. */
  motion?: Readonly<Record<string, AssetMotion>>;
};
export type SnapshotResult = { ok: true; snapshot: Snapshot } | { ok: false; errors: string[] };

const ShotSchema = z.object({
  id: ShotId,
  title: z.string().max(EXTERNAL_IDS.shotTitleChars, `shot titles are at most ${EXTERNAL_IDS.shotTitleChars} characters`),
  caption: z.string().max(EXTERNAL_IDS.shotCaptionChars, `shot captions are at most ${EXTERNAL_IDS.shotCaptionChars} characters`),
  durationS: z.number().finite().min(EXTERNAL_IDS.shotMinS, `a shot lasts at least ${EXTERNAL_IDS.shotMinS} s`).max(EXTERNAL_IDS.shotMaxS, `a shot lasts at most ${EXTERNAL_IDS.shotMaxS} s`),
  transition: z.enum(["cut", "fade"]),
}).strict();
const ShotsSchema = z.array(ShotSchema).max(LIMITS.shots, `at most ${LIMITS.shots} shots`);

const built = new WeakSet<object>();

/** Throws unless the value came from buildSnapshot. Every entry point of evaluate, check and export calls it. */
export function assertSnapshot(value: unknown): asserts value is Snapshot {
  if (typeof value !== "object" || value === null || !built.has(value)) throw new TypeError("pass a snapshot made by buildSnapshot");
}
export const isSnapshot = (value: unknown): value is Snapshot => typeof value === "object" && value !== null && built.has(value);

export function buildSnapshot(src: SnapshotSource): SnapshotResult {
  const parsed = parseScene(src.scene);
  if (!parsed.ok) return parsed;
  const scene = parsed.scene;
  const reserved = reservedKeyPath(src.shots, ["shots"]);
  if (reserved) return { ok: false, errors: [`${reserved}: this name is reserved; pick another`] };
  const shotsIn = normalizeInput(src.shots);
  if (!shotsIn.ok) return { ok: false, errors: ["shots: the shots are not plain data"] };
  const sh = ShotsSchema.safeParse(shotsIn.value);
  if (!sh.success) return { ok: false, errors: sh.error.issues.slice(0, 20).map((i) => `shots${i.path.length ? `.${i.path.map(String).join(".")}` : ""}: ${i.message}`) };
  const shots = normalizeJson(sh.data) as ShotInput[];
  const tl = buildTimeline(scene, shots);
  if (!tl.ok) return tl;

  const errors: string[] = [];
  // The catalog keeps every accepted profile and motion, used or not, so an edit that drops the last member of an
  // asset can be undone to the same revision. Only entries this package already validated are carried unused.
  const assets: Record<string, AssetProfile> = Object.create(null);
  const motion: Record<string, AssetMotion> = Object.create(null);
  const catalog = { assets: Object.create(null) as Record<string, AssetProfile>, motion: Object.create(null) as Record<string, AssetMotion> };
  const own = <T>(r: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (r && Object.prototype.hasOwnProperty.call(r, k) ? r[k] : undefined);
  const used = new Set(usedDigests(scene));
  for (const d of used) {
    const pIn = own(src.assets, d);
    if (pIn === undefined) continue;
    const p = checkProfile(d, pIn);
    if (!p.ok) { errors.push(...p.errors); continue; }
    assets[d] = catalog.assets[d] = p.value;
    const mIn = own(src.motion, d);
    if (mIn === undefined) continue;
    const m = checkMotion(d, mIn, p.value);
    if (!m.ok) { errors.push(...m.errors); continue; }
    motion[d] = catalog.motion[d] = m.value;
  }
  for (const d of Object.keys(src.motion ?? {})) {
    if (used.has(d) && !own(src.assets, d)) errors.push(`motion for asset ${d.slice(0, 12)}: there is no profile for the file these samples belong to`);
  }
  if (errors.length) return { ok: false, errors: errors.slice(0, 20) };
  // Supplied entries the scene does not use yet are kept when they are valid and ignored when not: they cannot
  // affect this snapshot, only a later edit that uses them (which validates them again by identity).
  for (const d of Object.keys(src.assets ?? {})) {
    if (used.has(d)) continue;
    const p = checkProfile(d, own(src.assets, d));
    if (!p.ok) continue;
    catalog.assets[d] = p.value;
    const mIn = own(src.motion, d);
    const m = mIn === undefined ? null : checkMotion(d, mIn, p.value);
    if (m?.ok) catalog.motion[d] = m.value;
  }

  const revision = fingerprint(scene, shots, assets, motion);
  const snap = deepFreeze({ scene, shots, assets, motion, catalog, revision, sceneJson: parsed.json, sceneBytes: parsed.bytes }) as unknown as Snapshot;
  built.add(snap);
  return { ok: true, snapshot: snap };
}

export { deepFreeze };
