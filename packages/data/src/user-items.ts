import {
  CREATE_PAYLOAD_SCHEMAS, StashItemSchema, canvasRepresentation, unreviewedRights,
  type CreatableKind, type CreateItemInput, type CreatePayloadInput, type InputSizedMedia,
  type Rights, type SizedMedia, type StashItem, type UpdateItemInput,
} from "@stash/schema";
import { nowIso, uid } from "./util";

export const USER_SOURCE = "stash-studio";
export const newUserItemId = (): string => uid("u");
const ownedRights = (setAt: string): Rights => ({
  use: "owned", educationalUse: true, commercialUse: true, redistribution: false,
  attribution: "Stash owner (own work).", note: "Made in Stash House and marked as own work by the user.",
  basis: "user-declared own work", setAt,
});
const sized = (m: InputSizedMedia | null | undefined): SizedMedia | null =>
  m ? { media: m.media, width: m.width ?? null, height: m.height ?? null } : null;
const hostOf = (url: string) => new URL(url).hostname.replace(/^www\./, "");
type Built = { payload: StashItem["payload"]; cover: SizedMedia | null; colors: string[]; parts: string[]; size: { width: number | null; height: number | null } };
const NONE = { width: null, height: null };

function buildPayload<K extends CreatableKind>(kind: K, input: CreatePayloadInput<K>): Built {
  const mkSwatches = (list: readonly { name?: string | null; hex: string; role?: string | null; usage?: string | null }[] = []) =>
    list.map((s, i) => ({ name: s.name?.trim() || `Colour ${i + 1}`, hex: s.hex.toUpperCase(), role: s.role ?? null, usage: s.usage ?? null }));
  switch (kind) {
    case "link": {
      const p = input as CreatePayloadInput<"link">;
      return { payload: { url: p.url, domain: hostOf(p.url), description: p.description ?? null, ogImage: null, screenshot: null }, cover: null, colors: [], parts: [], size: NONE };
    }
    case "prompt": {
      const p = input as CreatePayloadInput<"prompt">;
      return { payload: { text: p.text, placeholder: false, targetModel: p.targetModel ?? null, variables: (p.variables ?? []).map((v) => ({ name: v.name, description: v.description ?? null, default: v.default ?? null })), result: null, catalogRef: null }, cover: null, colors: [], parts: ["text"], size: NONE };
    }
    case "palette": {
      const swatches = mkSwatches((input as CreatePayloadInput<"palette">).swatches);
      return { payload: { swatches }, cover: null, colors: swatches.map((s) => s.hex.slice(0, 7)), parts: ["swatches"], size: NONE };
    }
    case "recipe": {
      const p = input as CreatePayloadInput<"recipe">, steps = p.steps.map((s, i) => ({ n: i + 1, title: s.title, body: s.body ?? "", tool: s.tool ?? null, params: s.params ?? {}, refs: s.refs ?? [], media: sized(s.media), atS: s.atS ?? null }));
      const result = sized(p.result), cover = result ?? steps.find((s) => s.media)?.media ?? null;
      return { payload: { domain: p.domain, goal: p.goal, inputs: p.inputs ?? [], steps, outputs: p.outputs ?? [], tools: p.tools ?? [], ingredients: (p.ingredients ?? []).map((g) => ({ name: g.name, amount: g.amount ?? null, ref: g.ref ?? null })), difficulty: p.difficulty ?? null, durationMin: p.durationMin ?? null, result, takesRecipe: null }, cover, colors: [], parts: ["body"], size: cover ?? NONE };
    }
    case "editing-tactic": {
      const p = input as CreatePayloadInput<"editing-tactic">, before = sized(p.before), after = sized(p.after), examples = (p.examples ?? []).map((e) => ({ media: sized(e.media)!, note: e.note ?? null }));
      const cover = after ?? before ?? examples[0]?.media ?? null;
      return { payload: { domain: p.domain, when: p.when, how: p.how, params: (p.params ?? []).map((x) => ({ name: x.name, default: x.default ?? null, min: x.min ?? null, max: x.max ?? null })), pitfalls: p.pitfalls ?? [], before, after, examples, related: p.related ?? [], timestamps: p.timestamps ?? [] }, cover, colors: [], parts: ["body"], size: cover ?? NONE };
    }
    case "image": {
      const p = input as CreatePayloadInput<"image">, size = { width: p.width ?? null, height: p.height ?? null };
      return { payload: { media: p.media, ...size }, cover: { media: p.media, ...size }, colors: [], parts: [], size };
    }
    case "video": {
      const p = input as CreatePayloadInput<"video">, size = { width: p.width ?? null, height: p.height ?? null }, poster = p.poster ?? null;
      return { payload: { media: p.media, poster, ...size, durationS: p.durationS ?? null, chapters: [] }, cover: poster ? { media: poster, ...size } : null, colors: [], parts: [], size };
    }
    case "site-template": {
      const p = input as CreatePayloadInput<"site-template">, pages = p.pages.map((x) => ({ name: x.name, url: x.url ?? null, media: sized(x.media)!, fullHeight: null })), palette = mkSwatches(p.palette), cover = pages[0]!.media;
      return { payload: { variant: "user", scope: "site", pages, demoUrl: p.demoUrl, tech: p.tech ?? [], palette, typefaces: [], prompt: null, motion: null, sourceFolder: null }, cover, colors: palette.map((s) => s.hex.slice(0, 7)), parts: [], size: cover };
    }
  }
  throw new Error(`not a creatable kind: ${String(kind)}`);
}

type UserItemOrigin = { source: string; sourceUrl: string; sourceMeta: Record<string, unknown>; rights: Rights };
export function buildUserItem(input: CreateItemInput, opts: { id?: string; now?: string; origin?: UserItemOrigin } = {}): StashItem {
  const now = opts.now ?? nowIso(), origin = opts.origin, built = buildPayload(input.kind, input.payload as CreatePayloadInput<typeof input.kind>);
  const links = input.kind === "link" ? [{ label: (built.payload as { domain: string }).domain, url: input.payload.url }] : input.kind === "site-template" ? [{ label: hostOf(input.payload.demoUrl), url: input.payload.demoUrl }] : [];
  return StashItemSchema.parse({
    id: opts.id ?? newUserItemId(), kind: input.kind, title: input.title, summary: input.summary ?? null, tags: input.tags ?? [], referenceType: input.referenceType, colors: input.colors ?? built.colors, boards: [], cover: built.cover, assets: [], links,
    provenance: { origin: "user", source: origin?.source ?? USER_SOURCE, sourceUrl: origin?.sourceUrl ?? (input.kind === "link" ? input.payload.url : input.kind === "site-template" ? input.payload.demoUrl : input.kind === "image" ? (input.sourceUrl ?? null) : null), packetPath: null, packetType: null, run: null, derivedFrom: null, sourceMeta: origin?.sourceMeta ?? {} },
    rights: origin?.rights ?? (input.owned ? ownedRights(now.slice(0, 10)) : unreviewedRights(now.slice(0, 10))),
    commercialReference: null, docPath: null, canvas: canvasRepresentation(input.kind, built.size, built.parts), createdAt: now, updatedAt: now, payload: built.payload,
  });
}
export class PatchError extends Error { constructor(message: string, readonly detail?: unknown) { super(message); } }

export function applyItemPatch(existing: StashItem, patch: UpdateItemInput, now: string = nowIso()): StashItem {
  if (existing.provenance.origin === "derived") throw new PatchError("derived item: edit not allowed");
  if (existing.provenance.origin !== "user") throw new PatchError("only user items can be changed");
  if (!(existing.kind in CREATE_PAYLOAD_SCHEMAS)) throw new PatchError(`items of kind ${existing.kind} cannot be changed`);
  const kind = existing.kind as CreatableKind;
  let { payload, cover, canvas, links, provenance } = existing, derivedColors: string[] | null = null;
  if (patch.payload !== undefined) {
    const parsed = CREATE_PAYLOAD_SCHEMAS[kind].safeParse(patch.payload);
    if (!parsed.success) throw new PatchError(`bad ${kind} payload`, parsed.error.issues);
    const built = buildPayload(kind, parsed.data as CreatePayloadInput<typeof kind>);
    ({ payload, cover } = built);
    canvas = canvasRepresentation(kind, built.size, built.parts);
    if (kind === "palette") derivedColors = built.colors;
    if (kind === "site-template") {
      if (existing.colors.join() === (existing.payload as { palette: { hex: string }[] }).palette.map((s) => s.hex.slice(0, 7)).join()) derivedColors = built.colors;
      const oldUrl = (existing.payload as { demoUrl: string | null }).demoUrl, url = (payload as { demoUrl: string }).demoUrl;
      if (oldUrl && existing.links[0]?.url === oldUrl) links = [{ label: hostOf(url), url }, ...existing.links.slice(1)];
      if (oldUrl && existing.provenance.sourceUrl === oldUrl) provenance = { ...existing.provenance, sourceUrl: url };
    }
    if (kind === "link") {
      const p = payload as { url: string; domain: string };
      links = [{ label: p.domain, url: p.url }, ...existing.links.slice(1)];
      provenance = { ...existing.provenance, sourceUrl: p.url };
    }    // A recorded content hash describes the media it was taken from: once the media is replaced it no longer matches,
    // so content matching (research saves) must not answer for bytes the item no longer holds.
    if ((kind === "image" || kind === "video") && JSON.stringify((existing.payload as { media?: unknown }).media) !== JSON.stringify((payload as { media?: unknown }).media)
      && provenance.sourceMeta && "sha256" in provenance.sourceMeta) {
      const { sha256: _dropped, ...sourceMeta } = provenance.sourceMeta;
      provenance = { ...provenance, sourceMeta };
    }
  }
  if (patch.owned === true && (existing.provenance.madeFrom?.length ?? 0) > 0)
    throw new PatchError("this item was made from other library items; its rights follow its sources");
  const rights = patch.owned === undefined ? existing.rights : patch.owned ? ownedRights(now.slice(0, 10)) : unreviewedRights(now.slice(0, 10));
  return StashItemSchema.parse({
    ...existing, title: patch.title ?? existing.title, summary: patch.summary === undefined ? existing.summary : patch.summary,
    tags: patch.tags ?? existing.tags, referenceType: patch.referenceType === undefined ? existing.referenceType : patch.referenceType ?? undefined,
    colors: patch.colors ?? derivedColors ?? existing.colors, payload, cover, canvas, links, provenance, rights, updatedAt: now,
  });
}
