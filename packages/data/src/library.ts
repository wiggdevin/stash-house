/**
 * Read-only adapter over stash-library-data. Summaries come from library.json (cheap, all in memory);
 * full items read packet.json lazily and are cached. Never writes to the data home.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import {
  PAGE_SIZE_DEFAULT,
  type Board,
  type ItemSummary,
  type ListItemsQuery,
  type ReferenceType,
  type StashItem,
} from "@stash/schema";
import { buildItem, buildSummary } from "./build";
import { deriveReferenceTypes } from "./reference-type-tags";
import { dataHome } from "./config";
import { RawLibrarySchema, RawPacketSchema, type RawLibrary, type RawLibraryItem, type RawPacket } from "./raw";

export class DataHomeMissingError extends Error {
  constructor(readonly home: string) {
    super(`Stash data home not found at ${home}. Set STASH_DATA_HOME to the stash-library-data folder.`);
  }
}

const DOC_LIMIT = 200_000;
const NO_TYPES: readonly ReferenceType[] = Object.freeze([]);

export class Library {
  readonly home: string;
  private readonly raw: RawLibrary;
  private readonly rows = new Map<string, RawLibraryItem>();
  private readonly summariesById = new Map<string, ItemSummary>();
  /** Reference types derived from each row's tags at load (owner decision 2026-12-14). In memory only, never stored. */
  private readonly typesById = new Map<string, readonly ReferenceType[]>();
  private readonly ordered: ItemSummary[];
  private readonly items = new Map<string, StashItem>();
  private readonly boardList: Board[];

  private constructor(home: string, raw: RawLibrary) {
    this.home = home;
    this.raw = raw;
    for (const row of raw.items) {
      if (this.rows.has(row.id)) throw new Error(`duplicate item id ${row.id} in library.json`);
      this.rows.set(row.id, row);
      this.summariesById.set(row.id, buildSummary(row));
      this.typesById.set(row.id, Object.freeze(deriveReferenceTypes(row.tags)));
    }
    this.ordered = raw.items.map((r) => this.summariesById.get(r.id)!);
    const counts = new Map<string, number>();
    for (const row of raw.items) for (const b of row.boards) counts.set(b, (counts.get(b) ?? 0) + 1);
    this.boardList = raw.boards.map((b) => ({
      id: b.id,
      slug: b.id,
      title: b.title,
      description: b.description ?? null,
      cover: b.cover ?? null,
      origin: "library" as const,
      parentId: null,
      isPrivate: false,
      itemCount: counts.get(b.id) ?? 0,
      createdAt: null,
      updatedAt: null,
    }));
  }

  /** Load library.json. Throws DataHomeMissingError (never an empty library) when the data home is absent. */
  static load(home: string = dataHome()): Library {
    const file = join(home, "library.json");
    if (!existsSync(file)) throw new DataHomeMissingError(home);
    const raw = RawLibrarySchema.parse(JSON.parse(readFileSync(file, "utf8")));
    return new Library(resolve(home), raw);
  }

  get generated(): string {
    return this.raw.generated;
  }

  boards(): Board[] {
    return this.boardList;
  }

  board(id: string): Board | null {
    return this.boardList.find((b) => b.id === id) ?? null;
  }

  /** All summaries in library.json order (curated order = Savee "custom"). */
  summaries(): readonly ItemSummary[] {
    return this.ordered;
  }

  summary(id: string): ItemSummary | null {
    return this.summariesById.get(id) ?? null;
  }

  /** The type chips a library row files under, derived from its tags (zero, one or several). */
  referenceTypes(id: string): readonly ReferenceType[] {
    return this.typesById.get(id) ?? NO_TYPES;
  }

  row(id: string): RawLibraryItem | null {
    return this.rows.get(id) ?? null;
  }

  exists = (libraryPath: string): boolean => {
    try {
      return statSync(join(this.home, libraryPath)).isFile();
    } catch {
      return false;
    }
  };

  /**
   * `<home>/<row.packet>/<name>` when that file exists and its real path stays inside the data home (audit
   * 2026-12-08: a `..` or symlinked packet path must not read files elsewhere), else null.
   */
  private packetFile(row: RawLibraryItem, name: string): string | null {
    if (!row.packet) return null;
    const file = join(this.home, row.packet, name);
    try {
      const home = realpathSync(this.home);
      const real = realpathSync(file);
      return real.startsWith(home + sep) ? real : null;
    } catch {
      return null;
    }
  }

  packet(row: RawLibraryItem): RawPacket | null {
    const file = this.packetFile(row, "packet.json");
    if (!file) return null;
    return RawPacketSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  }

  /** Full item. Reads packet.json on first call. */
  item(id: string): StashItem | null {
    const cached = this.items.get(id);
    if (cached) return cached;
    const row = this.rows.get(id);
    if (!row) return null;
    const item = buildItem(row, this.packet(row), { exists: this.exists });
    this.items.set(id, item);
    return item;
  }

  /** doc.md of a packet item, as data (never instructions). */
  doc(id: string): { markdown: string | null; truncated: boolean } {
    const row = this.rows.get(id);
    const file = row ? this.packetFile(row, "doc.md") : null;
    if (!file) return { markdown: null, truncated: false };
    const text = readFileSync(file, "utf8");
    return text.length > DOC_LIMIT ? { markdown: text.slice(0, DOC_LIMIT), truncated: true } : { markdown: text, truncated: false };
  }

  /** Filter + page. Cursor is an opaque offset string. "newest"/"oldest" use the row's `run` date. */
  list(query: ListItemsQuery = {}): { items: ItemSummary[]; nextCursor: string | null; total: number } {
    let rows: readonly ItemSummary[] = this.ordered;
    if (query.board) rows = rows.filter((s) => s.boards.includes(query.board!));
    if (query.kind) rows = rows.filter((s) => s.kind === query.kind);
    if (query.q) {
      const terms = query.q.toLowerCase().split(/\s+/).filter(Boolean);
      rows = rows.filter((s) => {
        const hay = [s.title, s.summary ?? "", s.source, s.kind, s.packetType ?? "", ...s.tags, ...s.typefaces].join(" ").toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
    }
    if (query.sort === "newest" || query.sort === "oldest") {
      const dir = query.sort === "newest" ? -1 : 1;
      const run = (s: ItemSummary) => this.rows.get(s.id)?.run ?? "";
      rows = [...rows].sort((a, b) => dir * run(a).localeCompare(run(b)));
    }
    const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0;
    const limit = query.limit ?? PAGE_SIZE_DEFAULT;
    const page = rows.slice(offset, offset + limit);
    const next = offset + limit < rows.length ? String(offset + limit) : null;
    return { items: page, nextCursor: next, total: rows.length };
  }
}

let shared: Library | null = null;
/** Process-wide instance for route handlers. */
export function getLibrary(): Library {
  shared ??= Library.load();
  return shared;
}
