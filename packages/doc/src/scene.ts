// Ported from morphic-studio-clone/packages/doc/src/scene.ts (study clone). Strict-mode fixes only.
// Ops for the two docs a canvas node opens into: a 3D scene (`project:<fileId>:doc:scene3d-<sceneId>`) and a
// screenplay doc (`project:<fileId>:doc:<subdocGuid>`). Shapes are from capture/behaviour/06-new-3d-scene and
// 07-new-screenplay; element rules from the Morphic bundle (chunks/G68eJaFU.js: L0 order, I0 Enter map).
import * as Y from "yjs";
import { LOCAL, type Origin } from "./ops.ts";

const tx = <T>(doc: Y.Doc, origin: Origin, fn: () => T): T => {
  let out!: T;
  doc.transact(() => { out = fn(); }, origin);
  return out;
};

// ---------- 3D scene ----------

export const SCENE_SCHEMA = 4;

export interface SceneLighting {
  authored: boolean; ambientIntensity: number; ambientSkyColor: string; ambientGroundColor: string;
  sunAzimuth: number; sunElevation: number; fog: number;
}
export interface SceneLight {
  transform: { position: number[]; rotationDegrees: number[] };
  attachments: Record<string, unknown>; name: string; kind: "light";
  light: { type: "directional" | "point" | "spot"; intensity: number; distance: number; decay: number; angle: number; penumbra: number; castShadow: boolean };
  color: string; tracks: Record<string, unknown>; order: string;
}
export interface SceneCamera {
  cuts: Record<string, unknown>; name: string; position: number[]; lookAtTarget: number[];
  verticalFovDegrees: number; tracks: Record<string, unknown>; rig: Record<string, unknown>; order: string;
}
export interface SceneSettings {
  lighting: SceneLighting; output: Record<string, unknown>; durationSeconds: number; framesPerSecond: number;
  atmosphere: string; stagingPresets: Record<string, unknown>;
}
export interface SceneSnapshot {
  control: { sceneSchema?: number };
  metadata: { version?: number; defaultSetVersion?: number; name?: string; activeCameraId?: string };
  settings: Partial<SceneSettings>;
  objects: Record<string, SceneLight>;
  cameras: Record<string, SceneCamera>;
}

/** The default set every new scene gets (identical in 06-new-3d-scene and the onboarding scene doc). */
export const SCENE_DEFAULTS = {
  lighting: {
    authored: true, ambientIntensity: 1.8, ambientSkyColor: "#bdcbea", ambientGroundColor: "#55504c",
    sunAzimuth: 324.4623222080256, sunElevation: 49.29681129933657, fog: 1,
  } satisfies SceneLighting,
  durationSeconds: 8,
  framesPerSecond: 24,
  atmosphere: "studio",
  lights: [
    { slot: "sun", name: "Sun", position: [-5, 10, 7], rotationDegrees: [-55.008, -22.275, -28.435], color: "#fff1d8", type: "directional", intensity: 3.2, castShadow: true },
    { slot: "fill", name: "Fill", position: [5, 4, -6], rotationDegrees: [-146.31, 34.736, 159.2], color: "#a9c7ff", type: "directional", intensity: 1.2, castShadow: false },
    { slot: "warm-glow", name: "Warm glow", position: [0.3, 1.7, -3.1], rotationDegrees: [-151.26, 4.85, 177.345], color: "#ffba6e", type: "point", intensity: 18, castShadow: false },
  ] as const,
  camera: { slot: "shot-camera", name: "Shot camera", position: [8, 6, 10], lookAtTarget: [0, 1, 0], verticalFovDegrees: 43 },
};

/** Mood options and light setups as the bundle names them (lighting.looks / lighting.presets). */
export const SCENE_MOODS = [
  ["studio", "Studio"], ["dusk", "Dusk"], ["daylight", "Daylight"], ["goldenHour", "Golden hour"], ["night", "Night"],
  ["interiorWarm", "Warm interior"], ["interiorCool", "Cool interior"], ["club", "Club"],
] as const;
export const SCENE_LIGHT_SETUPS = [
  ["threePoint", "Three-point"], ["softDaylight", "Soft daylight"], ["goldenHour", "Golden hour"], ["dramatic", "Dramatic"], ["neon", "Neon"],
] as const;

/**
 * Default object ids are v5-shaped and differ per scene (06 vs the onboarding scene), so they derive from the
 * scene id. Morphic's namespace is unknown (INFERRED): this hash only has to be stable, so two clients that both
 * initialise an empty scene write the same keys and converge.
 */
export function sceneObjectId(sceneId: string, slot: string): string {
  const s = `${sceneId}:${slot}`;
  let hex = "";
  for (const seed of [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b]) {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    hex += h.toString(16).padStart(8, "0");
  }
  const v = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${v}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const ymap = (entries: Record<string, unknown> = {}) => {
  const m = new Y.Map<unknown>();
  for (const [k, v] of Object.entries(entries)) m.set(k, v);
  return m;
};

export const isSceneInitialised = (doc: Y.Doc) => doc.getMap("control").has("sceneSchema");

/** Origin for default content an opener writes into an empty doc. Not LOCAL, so no UndoManager tracks it. */
export const INIT = "doc-init";
/**
 * Default content is written by a throwaway doc with a fixed client id, so every opener produces the same update
 * (same struct ids, same content) and Yjs merges two concurrent inits into one, nested maps included. The content may
 * depend only on ids that every opener knows the same way; anything else would diverge silently under one struct id.
 * Change GENESIS_CLIENT if the default content ever changes, or old and new openers would collide on one id.
 * Re-applying a known genesis update is a no-op, so a doc whose genesis content was deleted (peers' merged deletes
 * emptied the screenplay) takes the next unused id: openers that see the same doc still pick the same one.
 */
const GENESIS_CLIENT = 1;
function applyGenesis(doc: Y.Doc, origin: Origin, write: (g: Y.Doc) => void): void {
  const known = Y.decodeStateVector(Y.encodeStateVector(doc));
  let id = GENESIS_CLIENT;
  while (known.has(id)) id++;
  const g = new Y.Doc();
  g.clientID = id;
  g.transact(() => write(g));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(g), origin);
  g.destroy();
}

const SCENE_DEFAULT_NAME = "3D Scene";

/**
 * Write the default scene into an empty scene doc. Returns false (and writes nothing) when it already has one.
 * Safe for every opener to call after sync: concurrent inits converge (see applyGenesis). A `name` other than the
 * default is set afterwards as an ordinary edit.
 */
export function initScene(doc: Y.Doc, o: { sceneId: string; name?: string }, origin: Origin = INIT): boolean {
  if (isSceneInitialised(doc)) return false;
  const d = SCENE_DEFAULTS;
  const cameraId = sceneObjectId(o.sceneId, d.camera.slot);
  applyGenesis(doc, origin, (g) => {
    g.getMap("control").set("sceneSchema", SCENE_SCHEMA);
    const meta = g.getMap("metadata");
    meta.set("version", 1);
    meta.set("defaultSetVersion", 1);
    meta.set("name", SCENE_DEFAULT_NAME);
    meta.set("activeCameraId", cameraId);
    const settings = g.getMap("settings");
    settings.set("lighting", ymap(d.lighting));
    settings.set("output", ymap());
    settings.set("durationSeconds", d.durationSeconds);
    settings.set("framesPerSecond", d.framesPerSecond);
    settings.set("atmosphere", d.atmosphere);
    settings.set("stagingPresets", ymap());
    const objects = g.getMap("objects");
    d.lights.forEach((l, i) => {
      objects.set(sceneObjectId(o.sceneId, l.slot), ymap({
        transform: ymap({ position: [...l.position], rotationDegrees: [...l.rotationDegrees] }),
        attachments: ymap(),
        name: l.name,
        kind: "light",
        light: ymap({ type: l.type, intensity: l.intensity, distance: 9, decay: 2, angle: 30, penumbra: 0.3, castShadow: l.castShadow }),
        color: l.color,
        tracks: ymap(),
        order: `a${i}`,
      }));
    });
    g.getMap("cameras").set(cameraId, ymap({
      cuts: ymap(), name: d.camera.name, position: [...d.camera.position], lookAtTarget: [...d.camera.lookAtTarget],
      verticalFovDegrees: d.camera.verticalFovDegrees, tracks: ymap(), rig: ymap(), order: "a0",
    }));
  });
  if (o.name && o.name !== SCENE_DEFAULT_NAME) tx(doc, origin, () => doc.getMap("metadata").set("name", o.name));
  return true;
}

export function sceneSnapshot(doc: Y.Doc): SceneSnapshot {
  return {
    control: doc.getMap("control").toJSON(),
    metadata: doc.getMap("metadata").toJSON(),
    settings: doc.getMap("settings").toJSON(),
    objects: doc.getMap("objects").toJSON() as Record<string, SceneLight>,
    cameras: doc.getMap("cameras").toJSON() as Record<string, SceneCamera>,
  };
}

const finitePositive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Shot length, frame rate and mood. Values that are not valid are ignored. */
export function setSceneSettings(doc: Y.Doc, patch: Partial<Pick<SceneSettings, "durationSeconds" | "framesPerSecond" | "atmosphere">>, origin: Origin = LOCAL): void {
  const s = doc.getMap("settings");
  tx(doc, origin, () => {
    if (finitePositive(patch.durationSeconds)) s.set("durationSeconds", patch.durationSeconds);
    const fps = finitePositive(patch.framesPerSecond) ? Math.round(patch.framesPerSecond) : 0;
    if (fps >= 1) s.set("framesPerSecond", fps);
    if (typeof patch.atmosphere === "string" && SCENE_MOODS.some(([k]) => k === patch.atmosphere)) s.set("atmosphere", patch.atmosphere);
  });
}

const HEX = /^#[0-9a-f]{6}$/i;

/** Fill light, sky and ground colour, fog (the Lighting section of the Scene panel). */
export function setSceneLighting(doc: Y.Doc, patch: Partial<Pick<SceneLighting, "ambientIntensity" | "ambientSkyColor" | "ambientGroundColor" | "fog">>, origin: Origin = LOCAL): void {
  const s = doc.getMap("settings");
  tx(doc, origin, () => {
    let l = s.get("lighting") as Y.Map<unknown> | undefined;
    if (!(l instanceof Y.Map)) { l = ymap(); s.set("lighting", l); }
    const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
    if (num(patch.ambientIntensity)) l.set("ambientIntensity", patch.ambientIntensity);
    if (num(patch.fog)) l.set("fog", patch.fog);
    if (typeof patch.ambientSkyColor === "string" && HEX.test(patch.ambientSkyColor)) l.set("ambientSkyColor", patch.ambientSkyColor.toLowerCase());
    if (typeof patch.ambientGroundColor === "string" && HEX.test(patch.ambientGroundColor)) l.set("ambientGroundColor", patch.ambientGroundColor.toLowerCase());
  });
}

// ---------- screenplay ----------

export const SCREENPLAY_ELEMENTS = ["scene_heading", "action", "character", "dialogue", "parenthetical", "transition", "shot"] as const;
export type ScreenplayElement = (typeof SCREENPLAY_ELEMENTS)[number];
/** Enter starts this element after the current one (bundle I0). */
export const SCREENPLAY_NEXT: Record<ScreenplayElement, ScreenplayElement> = {
  scene_heading: "action", action: "action", character: "dialogue", parenthetical: "dialogue",
  dialogue: "action", transition: "scene_heading", shot: "action",
};
export const SCREENPLAY_VARIANT_PREFIX = "screenplay-";
export interface ScreenplayLine { element: ScreenplayElement; text: string }

const CONTENT = "content";
const isElement = (s: unknown): s is ScreenplayElement => SCREENPLAY_ELEMENTS.includes(s as ScreenplayElement);

function paragraph(line: ScreenplayLine): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  p.setAttribute("variant", SCREENPLAY_VARIANT_PREFIX + line.element);
  if (line.text) p.insert(0, [new Y.XmlText(line.text)]);
  return p;
}

/**
 * A new screenplay doc holds one empty scene heading (07-new-screenplay). Returns false when content exists. Every
 * opener may call it after sync: concurrent inits converge on one paragraph (see applyGenesis).
 */
export function initScreenplayContent(subdoc: Y.Doc, origin: Origin = INIT): boolean {
  if (subdoc.getXmlFragment(CONTENT).length) return false;
  applyGenesis(subdoc, origin, (g) => g.getXmlFragment(CONTENT).insert(0, [paragraph({ element: "scene_heading", text: "" })]));
  return true;
}

function lineOf(node: Y.XmlElement | Y.XmlText): ScreenplayLine {
  if (node instanceof Y.XmlText) return { element: "action", text: node.toString() };
  const v = String(node.getAttribute("variant") ?? "").replace(SCREENPLAY_VARIANT_PREFIX, "");
  let text = "";
  for (const c of node.toArray()) if (c instanceof Y.XmlText) text += textOf(c);
  return { element: isElement(v) ? v : "action", text };
}
const textOf = (t: Y.XmlText) => (t.toDelta() as { insert: unknown }[]).map((d) => (typeof d.insert === "string" ? d.insert : "")).join("");

export function screenplayLines(subdoc: Y.Doc): ScreenplayLine[] {
  return subdoc.getXmlFragment(CONTENT).toArray().map((n) => lineOf(n as Y.XmlElement | Y.XmlText));
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The one changed span between two strings: common prefix and suffix, never splitting a surrogate pair. */
function textDiff(a: string, b: string): { at: number; remove: number; insert: string } {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p > 0 && p < a.length && isHigh(a.charCodeAt(p - 1)) && isLow(a.charCodeAt(p))) p--;
  let q = 0;
  while (q < max - p && a.charCodeAt(a.length - 1 - q) === b.charCodeAt(b.length - 1 - q)) q++;
  if (q > 0 && a.length - q > 0 && isLow(a.charCodeAt(a.length - q)) && isHigh(a.charCodeAt(a.length - q - 1))) q--;
  return { at: p, remove: a.length - p - q, insert: b.slice(p, b.length - q) };
}

/**
 * Edit a paragraph's text in place, character by character, so concurrent edits to one line merge. Offsets are flat
 * over all its text children (two peers typing into one empty paragraph leave two). Inserted text takes the marks of
 * the character before it.
 */
function editText(p: Y.XmlElement, from: string, to: string): void {
  if (from === to) return;
  const { at, remove, insert } = textDiff(from, to);
  const texts = () => p.toArray().filter((c): c is Y.XmlText => c instanceof Y.XmlText);
  if (remove) {
    let off = 0;
    const cuts: [Y.XmlText, number, number][] = [];
    for (const t of texts()) {
      const len = textOf(t).length;
      const s = Math.max(at, off), e = Math.min(at + remove, off + len);
      if (e > s) cuts.push([t, s - off, e - s]);
      off += len;
    }
    for (const [t, i, n] of cuts) t.delete(i, n);
  }
  if (!insert) return;
  let off = 0;
  for (const t of texts()) {
    const len = textOf(t).length;
    if (at <= off + len) { t.insert(at - off, insert); return; }
    off += len;
  }
  p.insert(p.length, [new Y.XmlText(insert)]);
}

/**
 * Make the content equal `lines` with the smallest edit: unchanged lines at the start and end keep their paragraphs,
 * changed lines between them are edited in place (element attribute and character-level text), and the rest are
 * real paragraph inserts or deletes. Peers editing other lines, or other characters of the same line, keep their edits.
 */
export function setScreenplayLines(subdoc: Y.Doc, lines: ScreenplayLine[], origin: Origin = LOCAL): void {
  const frag = subdoc.getXmlFragment(CONTENT);
  tx(subdoc, origin, () => {
    const nodes = frag.toArray() as (Y.XmlElement | Y.XmlText)[];
    const have = nodes.map(lineOf);
    const same = (i: number, j: number) => nodes[i] instanceof Y.XmlElement && have[i]!.element === lines[j]!.element && have[i]!.text === lines[j]!.text;
    let pre = 0;
    while (pre < have.length && pre < lines.length && same(pre, pre)) pre++;
    let suf = 0;
    while (suf < have.length - pre && suf < lines.length - pre && same(have.length - 1 - suf, lines.length - 1 - suf)) suf++;
    const oldMid = have.length - pre - suf, newMid = lines.length - pre - suf;
    const paired = Math.min(oldMid, newMid);
    for (let k = 0; k < paired; k++) {
      const i = pre + k, n = nodes[i], want = lines[i];
      if (!(n instanceof Y.XmlElement)) { frag.delete(i, 1); frag.insert(i, [paragraph(want!)]); continue; }
      if (have[i]!.element !== want!.element) n.setAttribute("variant", SCREENPLAY_VARIANT_PREFIX + want!.element);
      editText(n, have[i]!.text, want!.text);
    }
    if (oldMid > newMid) frag.delete(pre + paired, oldMid - newMid);
    if (newMid > oldMid) frag.insert(pre + paired, lines.slice(pre + paired, pre + newMid).map(paragraph));
  });
}

export interface ScreenplayPos { line: number; offset: number }

/**
 * Paste plain text over the range start..end (document order): the range is removed first, then each pasted line
 * becomes a line of the start line's element. Returns the new lines and the caret after the pasted text.
 */
export function screenplayPaste(lines: ScreenplayLine[], start: ScreenplayPos, end: ScreenplayPos, text: string): { lines: ScreenplayLine[]; caret: ScreenplayPos } {
  if (end.line < start.line || (end.line === start.line && end.offset < start.offset)) [start, end] = [end, start];
  const first = lines[start.line], last = lines[end.line];
  if (!first || !last) return { lines, caret: start };
  const before = first.text.slice(0, start.offset), after = last.text.slice(end.offset);
  const parts = text.replace(/\r\n?/g, "\n").split("\n");
  const add = parts.map((t, i) => ({ element: first.element, text: (i === 0 ? before : "") + t + (i === parts.length - 1 ? after : "") }));
  const next = [...lines.slice(0, start.line), ...add, ...lines.slice(end.line + 1)];
  const tail = parts[parts.length - 1]!.length;
  return { lines: next, caret: { line: start.line + parts.length - 1, offset: (parts.length === 1 ? before.length : 0) + tail } };
}
