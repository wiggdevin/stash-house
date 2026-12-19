import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { PAGE_SIZE_DEFAULT, type Board, type ItemSummary, type ListItemsQuery, type ReferenceType, type StashItem } from "@stash/schema";
import { buildItem, buildSummary } from "./build";
import { deriveReferenceTypes } from "./reference-type-tags";
import { dataHome } from "./config";
import { RawLibrarySchema, RawPacketSchema, type RawLibrary, type RawLibraryItem, type RawPacket } from "./raw";

export class DataHomeMissingError extends Error {
  constructor(readonly home: string) { super(`Stash data home not found at ${home}. Set STASH_DATA_HOME to the stash-library-data folder.`); }
}

const DOC_LIMIT = 200_000, NO_TYPES: readonly ReferenceType[] = Object.freeze([]);

export class Library {
  readonly home: string;
  private readonly raw: RawLibrary;
  private readonly rows = new Map<string, RawLibraryItem>();
  private readonly summariesById = new Map<string, ItemSummary>();
  private readonly typesById = new Map<string, readonly ReferenceType[]>();
  private readonly ordered: ItemSummary[];
  private readonly items = new Map<string, StashItem>();
  private readonly boardList: Board[];

  private constructor(home: string, raw: RawLibrary) {
    this.home = home;
    this.raw = raw;
    const counts = new Map<string, number>();
    for (const row of raw.items) {
      if (this.rows.has(row.id)) throw new Error(`duplicate item id ${row.id} in library.json`);
      this.rows.set(row.id, row);
      this.summariesById.set(row.id, buildSummary(row));
      this.typesById.set(row.id, Object.freeze(deriveReferenceTypes(row.tags)));
      for (const b of row.boards) counts.set(b, (counts.get(b) ?? 0) + 1);
    }
    this.ordered = raw.items.map((r) => this.summariesById.get(r.id)!);
    this.boardList = raw.boards.map((b) => ({
      id: b.id, slug: b.id, title: b.title, description: b.description ?? null, cover: b.cover ?? null,
      origin: "library" as const, parentId: null, isPrivate: false, itemCount: counts.get(b.id) ?? 0, createdAt: null, updatedAt: null,
    }));
  }

  static load(home: string = dataHome()): Library {
    const file = join(home, "library.json");
    if (!existsSync(file)) throw new DataHomeMissingError(home);
    return new Library(resolve(home), RawLibrarySchema.parse(JSON.parse(readFileSync(file, "utf8"))));
  }

  get generated(): string { return this.raw.generated; }
  boards = (): Board[] => this.boardList;
  board = (id: string): Board | null => this.boardList.find((b) => b.id === id) ?? null;
  summaries = (): readonly ItemSummary[] => this.ordered;
  summary = (id: string): ItemSummary | null => this.summariesById.get(id) ?? null;
  referenceTypes = (id: string): readonly ReferenceType[] => this.typesById.get(id) ?? NO_TYPES;
  row = (id: string): RawLibraryItem | null => this.rows.get(id) ?? null;
  exists = (libraryPath: string): boolean => { try { return statSync(join(this.home, libraryPath)).isFile(); } catch { return false; } };

  private packetFile(row: RawLibraryItem, name: string): string | null {
    if (!row.packet) return null;
    try {
      const real = realpathSync(join(this.home, row.packet, name));
      return real.startsWith(realpathSync(this.home) + sep) ? real : null;
    } catch { return null; }
  }

  packet(row: RawLibraryItem): RawPacket | null {
    const file = this.packetFile(row, "packet.json");
    return file ? RawPacketSchema.parse(JSON.parse(readFileSync(file, "utf8"))) : null;
  }

  item(id: string): StashItem | null {
    const cached = this.items.get(id), row = cached ? null : this.rows.get(id);
    if (cached || !row) return cached ?? null;
    const item = buildItem(row, this.packet(row), { exists: this.exists });
    this.items.set(id, item);
    return item;
  }

  doc(id: string): { markdown: string | null; truncated: boolean } {
    const row = this.rows.get(id), file = row ? this.packetFile(row, "doc.md") : null;
    if (!file) return { markdown: null, truncated: false };
    const text = readFileSync(file, "utf8");
    return text.length > DOC_LIMIT ? { markdown: text.slice(0, DOC_LIMIT), truncated: true } : { markdown: text, truncated: false };
  }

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
      const dir = query.sort === "newest" ? -1 : 1, run = (s: ItemSummary) => this.rows.get(s.id)?.run ?? "";
      rows = [...rows].sort((a, b) => dir * run(a).localeCompare(run(b)));
    }
    const offset = query.cursor ? Math.max(0, Number.parseInt(query.cursor, 10) || 0) : 0, limit = query.limit ?? PAGE_SIZE_DEFAULT;
    return { items: rows.slice(offset, offset + limit), nextCursor: offset + limit < rows.length ? String(offset + limit) : null, total: rows.length };
  }
}

let shared: Library | null = null;
export const getLibrary = (): Library => (shared ??= Library.load());
