/**
 * Build user items from validated create input (POST /api/items) and apply patches (PATCH /api/items/:id).
 * The server owns id, provenance, rights, canvas, cover and timestamps; the input never sets them.
 */
import {
  CREATE_PAYLOAD_SCHEMAS,
  StashItemSchema,
  canvasRepresentation,
  unreviewedRights,
  type CreatableKind,
  type CreateItemInput,
  type CreatePayloadInput,
  type InputSizedMedia,
  type MediaRef,
  type Rights,
  type SizedMedia,
  type StashItem,
  type UpdateItemInput,
} from "@stash/schema";

export const USER_SOURCE = "stash-studio";

export function newUserItemId(): string {
  return `u_${crypto.randomUUID().replaceAll("-", "")}`;
}

export function isCreatableKind(kind: string): kind is CreatableKind {
  return kind in CREATE_PAYLOAD_SCHEMAS;
}

/** Rights for an item the user marked as their own work. */
export function ownedRights(setAt: string): Rights {
  return {
    use: "owned",
    educationalUse: true,
    commercialUse: true,
    redistribution: false,
    attribution: "Stash owner (own work).",
    note: "Made in Stash House and marked as own work by the user.",
    basis: "user-declared own work",
    setAt,
  };
}

const sized = (m: InputSizedMedia | null | undefined): SizedMedia | null =>
  m ? { media: m.media, width: m.width ?? null, height: m.height ?? null } : null;

interface Built {
  payload: StashItem["payload"];
  cover: SizedMedia | null;
  /** Colours derived from the payload (palette swatches), used when the input sets none. */
  colors: string[];
  parts: string[];
  size: { width: number | null; height: number | null };
}

/** Payload, cover and canvas parts for one kind. `input` must already be parsed by CREATE_PAYLOAD_SCHEMAS[kind]. */
export function buildPayload<K extends CreatableKind>(kind: K, input: CreatePayloadInput<K>): Built {
  const none = { width: null, height: null };
  switch (kind) {
    case "link": {
      const p = input as CreatePayloadInput<"link">;
      const domain = new URL(p.url).hostname.replace(/^www\./, "");
      return { payload: { url: p.url, domain, description: p.description ?? null, ogImage: null, screenshot: null }, cover: null, colors: [], parts: [], size: none };
    }
    case "prompt": {
      const p = input as CreatePayloadInput<"prompt">;
      return {
        payload: {
          text: p.text,
          placeholder: false,
          targetModel: p.targetModel ?? null,
          variables: (p.variables ?? []).map((v) => ({ name: v.name, description: v.description ?? null, default: v.default ?? null })),
          result: null,
          catalogRef: null,
        },
        cover: null,
        colors: [],
        parts: ["text"],
        size: none,
      };
    }
    case "palette": {
      const p = input as CreatePayloadInput<"palette">;
      const swatches = p.swatches.map((s, i) => ({ name: s.name?.trim() || `Colour ${i + 1}`, hex: s.hex.toUpperCase(), role: s.role ?? null, usage: s.usage ?? null }));
      return { payload: { swatches }, cover: null, colors: swatches.map((s) => s.hex.slice(0, 7)), parts: ["swatches"], size: none };
    }
    case "recipe": {
      const p = input as CreatePayloadInput<"recipe">;
      const steps = p.steps.map((s, i) => ({
        n: i + 1,
        title: s.title,
        body: s.body ?? "",
        tool: s.tool ?? null,
        params: s.params ?? {},
        refs: s.refs ?? [],
        media: sized(s.media),
        atS: s.atS ?? null,
      }));
      const result = sized(p.result);
      const cover = result ?? steps.find((s) => s.media)?.media ?? null;
      return {
        payload: {
          domain: p.domain,
          goal: p.goal,
          inputs: p.inputs ?? [],
          steps,
          outputs: p.outputs ?? [],
          tools: p.tools ?? [],
          ingredients: (p.ingredients ?? []).map((g) => ({ name: g.name, amount: g.amount ?? null, ref: g.ref ?? null })),
          difficulty: p.difficulty ?? null,
          durationMin: p.durationMin ?? null,
          result,
          takesRecipe: null,
        },
        cover,
        colors: [],
        parts: ["body"],
        size: cover ?? none,
      };
    }
    case "editing-tactic": {
      const p = input as CreatePayloadInput<"editing-tactic">;
      const before = sized(p.before);
      const after = sized(p.after);
      const examples = (p.examples ?? []).map((e) => ({ media: sized(e.media)!, note: e.note ?? null }));
      const cover = after ?? before ?? examples[0]?.media ?? null;
      return {
        payload: {
          domain: p.domain,
          when: p.when,
          how: p.how,
          params: (p.params ?? []).map((x) => ({ name: x.name, default: x.default ?? null, min: x.min ?? null, max: x.max ?? null })),
          pitfalls: p.pitfalls ?? [],
          before,
          after,
          examples,
          related: p.related ?? [],
          timestamps: p.timestamps ?? [],
        },
        cover,
        colors: [],
        parts: ["body"],
        size: cover ?? none,
      };
    }
    case "image": {
      const p = input as CreatePayloadInput<"image">;
      const size = { width: p.width ?? null, height: p.height ?? null };
      return { payload: { media: p.media, ...size }, cover: { media: p.media, ...size }, colors: [], parts: [], size };
    }
    case "video": {
      const p = input as CreatePayloadInput<"video">;
      const size = { width: p.width ?? null, height: p.height ?? null };
      const poster: MediaRef | null = p.poster ?? null;
      return {
        payload: { media: p.media, poster, ...size, durationS: p.durationS ?? null, chapters: [] },
        // The grid cover is an image or poster, never the video file; no poster = no cover (4:5 tile).
        cover: poster ? { media: poster, ...size } : null,
        colors: [],
        parts: [],
        size,
      };
    }
    case "site-template": {
      const p = input as CreatePayloadInput<"site-template">;
      const pages = p.pages.map((x) => ({ name: x.name, url: x.url ?? null, media: sized(x.media)!, fullHeight: null }));
      const palette = (p.palette ?? []).map((s, i) => ({ name: s.name?.trim() || `Colour ${i + 1}`, hex: s.hex.toUpperCase(), role: null, usage: null }));
      const cover = pages[0]!.media;
      return {
        payload: {
          variant: "user",
          scope: "site",
          pages,
          demoUrl: p.demoUrl,
          tech: p.tech ?? [],
          palette,
          typefaces: [],
          prompt: null,
          motion: null,
          sourceFolder: null,
        },
        cover,
        colors: palette.map((s) => s.hex.slice(0, 7)),
        parts: [],
        size: cover,
      };
    }
  }
  throw new Error(`not a creatable kind: ${String(kind)}`);
}

/** Server-set source of an item saved from outside the store (a web reference); never taken from request input. */
export interface UserItemOrigin {
  source: string;
  sourceUrl: string;
  sourceMeta: Record<string, unknown>;
  rights: Rights;
}

/** A full StashItem from validated create input. `origin` is for server routes only (POST /api/items never sets it). */
export function buildUserItem(input: CreateItemInput, opts: { id?: string; now?: string; origin?: UserItemOrigin } = {}): StashItem {
  const now = opts.now ?? new Date().toISOString();
  const origin = opts.origin;
  const built = buildPayload(input.kind, input.payload as CreatePayloadInput<typeof input.kind>);
  return StashItemSchema.parse({
    id: opts.id ?? newUserItemId(),
    kind: input.kind,
    title: input.title,
    summary: input.summary ?? null,
    tags: input.tags ?? [],
    referenceType: input.referenceType,
    colors: input.colors ?? built.colors,
    boards: [],
    cover: built.cover,
    assets: [],
    links: linksOf(input, built),
    provenance: {
      origin: "user",
      source: origin?.source ?? USER_SOURCE,
      sourceUrl:
        origin?.sourceUrl ??
        (input.kind === "link" ? input.payload.url : input.kind === "site-template" ? input.payload.demoUrl : input.kind === "image" ? (input.sourceUrl ?? null) : null),
      packetPath: null,
      packetType: null,
      run: null,
      derivedFrom: null,
      sourceMeta: origin?.sourceMeta ?? {},
    },
    rights: origin?.rights ?? (input.owned ? ownedRights(now.slice(0, 10)) : unreviewedRights(now.slice(0, 10))),
    commercialReference: null,
    docPath: null,
    canvas: canvasRepresentation(input.kind, built.size, built.parts),
    createdAt: now,
    updatedAt: now,
    payload: built.payload,
  });
}

function linksOf(input: CreateItemInput, built: Built): { label: string; url: string }[] {
  if (input.kind === "link") return [{ label: (built.payload as { domain: string }).domain, url: input.payload.url }];
  if (input.kind === "site-template") return [{ label: new URL(input.payload.demoUrl).hostname.replace(/^www\./, ""), url: input.payload.demoUrl }];
  return [];
}

export class PatchError extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

/**
 * Apply a validated patch to a user item. id, kind, provenance and createdAt never change. A `payload` in the
 * patch is the whole create-payload for the item's kind; it is validated here and rebuilt like a create.
 */
export function applyItemPatch(existing: StashItem, patch: UpdateItemInput, now: string = new Date().toISOString()): StashItem {
  if (existing.provenance.origin === "derived") throw new PatchError("derived item: edit not allowed");
  if (existing.provenance.origin !== "user") throw new PatchError("only user items can be changed");
  if (!isCreatableKind(existing.kind)) throw new PatchError(`items of kind ${existing.kind} cannot be changed`);
  let payload = existing.payload;
  let cover = existing.cover;
  let canvas = existing.canvas;
  let derivedColors: string[] | null = null;
  if (patch.payload !== undefined) {
    const parsed = CREATE_PAYLOAD_SCHEMAS[existing.kind].safeParse(patch.payload);
    if (!parsed.success) throw new PatchError(`bad ${existing.kind} payload`, parsed.error.issues);
    const built = buildPayload(existing.kind, parsed.data as CreatePayloadInput<typeof existing.kind>);
    payload = built.payload;
    cover = built.cover;
    canvas = canvasRepresentation(existing.kind, built.size, built.parts);
    if (existing.kind === "palette") derivedColors = built.colors;
    // A site-template's colors come from its palette unless the user chose others: follow the new palette.
    if (existing.kind === "site-template") {
      const oldHexes = (existing.payload as { palette: { hex: string }[] }).palette.map((s) => s.hex.slice(0, 7));
      if (existing.colors.join() === oldHexes.join()) derivedColors = built.colors;
    }
  }
  // A link's destination also lives in links[0] and provenance.sourceUrl: keep them on the new URL.
  let links = existing.links;
  let provenance = existing.provenance;
  if (existing.kind === "link" && patch.payload !== undefined) {
    const p = payload as { url: string; domain: string };
    links = [{ label: p.domain, url: p.url }, ...existing.links.slice(1)];
    provenance = { ...existing.provenance, sourceUrl: p.url };
  }
  // A site-template's demo URL also lives in links[0] and, unless a server origin set it, provenance.sourceUrl.
  if (existing.kind === "site-template" && patch.payload !== undefined) {
    const oldUrl = (existing.payload as { demoUrl: string | null }).demoUrl;
    const url = (payload as { demoUrl: string }).demoUrl;
    // Only where they still hold the old demo URL: a saved Made site has none and keeps its Preview link and null source.
    if (oldUrl && existing.links[0]?.url === oldUrl) links = [{ label: new URL(url).hostname.replace(/^www\./, ""), url }, ...existing.links.slice(1)];
    if (oldUrl && existing.provenance.sourceUrl === oldUrl) provenance = { ...existing.provenance, sourceUrl: url };
  }
  // A saved make answers to its sources: "I own this" cannot lift the restrictions of the items it was made from.
  if (patch.owned === true && (existing.provenance.madeFrom?.length ?? 0) > 0) {
    throw new PatchError("this item was made from other library items; its rights follow its sources");
  }
  const rights =
    patch.owned === undefined ? existing.rights : patch.owned ? ownedRights(now.slice(0, 10)) : unreviewedRights(now.slice(0, 10));
  return StashItemSchema.parse({
    ...existing,
    title: patch.title ?? existing.title,
    summary: patch.summary === undefined ? existing.summary : patch.summary,
    tags: patch.tags ?? existing.tags,
    referenceType: patch.referenceType === undefined ? existing.referenceType : patch.referenceType ?? undefined,
    colors: patch.colors ?? derivedColors ?? existing.colors,
    payload,
    cover,
    canvas,
    links,
    provenance,
    rights,
    updatedAt: now,
  });
}
