/**
 * Typed client for the Stash House /api/ext/* routes, with hand-written response guards (no @stash/schema import:
 * the extension is built on its own). Every call sends `credentials: "omit"`: the server refuses cookies.
 * Server answers are data: a guard that does not match throws, and nothing from a response is ever run as code.
 * Every call refuses redirects (`redirect: "error"`): the token is only ever sent to the paired server itself.
 */
import { BodyTooLarge, readCapped } from "./media.ts";

export interface PairStart {
  pairId: string;
  userCode: string;
  approveUrl: string;
  expiresAt: string;
}
export interface PairToken {
  token: string;
  tokenId: string;
  scopes: string[];
  expiresAt: string;
}
export interface BoardRef {
  id: string;
  title: string;
  count: number;
}
export interface SavedItem {
  id: string;
  kind: string;
  title: string;
  createdAt: string;
  rights: { basis: string };
  sourceUrl: string | null;
  /** A same-server `/media/library|store/...` path for the item's cover, or null. The panel gets it as a data: URL from the worker. */
  cover: string | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (o: Obj, k: string): string => {
  const v = o[k];
  if (typeof v !== "string") throw new ApiError(0, `bad response: ${k}`);
  return v;
};

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function asPairStart(v: unknown): PairStart {
  if (!isObj(v)) throw new ApiError(0, "bad response");
  const out = { pairId: str(v, "pairId"), userCode: str(v, "userCode"), approveUrl: str(v, "approveUrl"), expiresAt: str(v, "expiresAt") };
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(out.userCode)) throw new ApiError(0, "bad response: userCode");
  return out;
}

export function asPairToken(v: unknown): PairToken {
  if (!isObj(v)) throw new ApiError(0, "bad response");
  const token = str(v, "token");
  if (!/^shx_[A-Za-z0-9_-]{43}$/.test(token)) throw new ApiError(0, "bad response: token");
  const scopes = v.scopes;
  if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === "string")) throw new ApiError(0, "bad response: scopes");
  return { token, tokenId: str(v, "tokenId"), scopes: scopes as string[], expiresAt: str(v, "expiresAt") };
}

export function asBoards(v: unknown): BoardRef[] {
  if (!isObj(v) || !Array.isArray(v.boards)) throw new ApiError(0, "bad response: boards");
  return v.boards.map((b) => {
    if (!isObj(b)) throw new ApiError(0, "bad response: board");
    return { id: str(b, "id"), title: str(b, "title"), count: typeof b.count === "number" ? b.count : 0 };
  });
}

export function asBoard(v: unknown): BoardRef {
  if (!isObj(v)) throw new ApiError(0, "bad response");
  return asBoards({ boards: [v.board] })[0]!;
}

export function asItem(v: unknown): SavedItem {
  if (!isObj(v)) throw new ApiError(0, "bad response: item");
  const rights = v.rights;
  const prov = v.provenance;
  if (!isObj(rights) || typeof rights.basis !== "string") throw new ApiError(0, "bad response: rights");
  return {
    id: str(v, "id"),
    kind: str(v, "kind"),
    title: str(v, "title"),
    createdAt: str(v, "createdAt"),
    rights: { basis: rights.basis },
    sourceUrl: isObj(prov) && typeof prov.sourceUrl === "string" ? prov.sourceUrl : null,
    cover: coverPath(v),
  };
}

/**
 * The item's cover as a path on the Stash House server: the item's `cover`, else its `cover` asset, else the first
 * image, else a video poster. Only library and store media (never a remote address).
 */
export function coverPath(item: unknown): string | null {
  if (!isObj(item)) return null;
  const ref = (m: unknown) => (isObj(m) && (m.root === "library" || m.root === "store") && typeof m.path === "string" && m.path && !m.path.split("/").includes("..") ? `/media/${m.root}/${m.path.split("/").map(encodeURIComponent).join("/")}` : null);
  const own = isObj(item.cover) ? ref(item.cover.media) : null;
  if (own) return own;
  const list = Array.isArray(item.assets) ? item.assets.filter(isObj) : [];
  const image = (a: Obj) => (a.kind === "image" || a.kind === "gif" ? ref(a.media) : ref(a.poster));
  for (const a of [...list.filter((a) => a.role === "cover"), ...list]) {
    const p = image(a);
    if (p) return p;
  }
  return null;
}

export function asSaved(v: unknown): SavedItem {
  if (!isObj(v)) throw new ApiError(0, "bad response");
  return asItem(v.item);
}

export function asRecent(v: unknown): SavedItem[] {
  if (!isObj(v) || !Array.isArray(v.items)) throw new ApiError(0, "bad response: items");
  return v.items.map(asItem);
}

/** Only a local Stash House: http on 127.0.0.1 or localhost (the manifest's host permissions). */
export function normalServerUrl(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(u.hostname) || u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

/** How a save was made (server SAVE_METHODS). Captures are sent as `kind: "image"`. */
export type SaveMethod = "menu" | "panel" | "hover" | "capture-visible" | "capture-full" | "capture-region";
/** Header that repeats `clientSaveId`, so the server can answer a replay before its quota check. */
export const REPLAY_HEADER = "x-stash-client-save-id";

export interface SaveMeta {
  kind: "image" | "video" | "link";
  pageUrl: string;
  pageTitle: string;
  assetUrl?: string;
  alt?: string;
  width?: number;
  height?: number;
  boardId?: string;
  method: SaveMethod;
  clientSaveId: string;
  extVersion: string;
}

/** Fit page data to the server's limits (it refuses anything longer). Page text is data and is only cut, never read. */
export function fitMeta(m: SaveMeta): SaveMeta {
  const out: SaveMeta = { ...m, pageTitle: m.pageTitle.slice(0, 200) };
  if (m.alt !== undefined) out.alt = m.alt.slice(0, 500);
  for (const k of ["width", "height"] as const) {
    const n = m[k];
    if (n === undefined || !Number.isInteger(n) || n <= 0 || n > 100_000) delete out[k];
  }
  if (m.assetUrl !== undefined && (m.assetUrl.length > 2048 || !/^https?:/.test(m.assetUrl))) delete out.assetUrl;
  return out;
}

export class Client {
  readonly server: string;
  private readonly token: string | null;
  constructor(server: string, token: string | null) {
    this.server = server;
    this.token = token;
  }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30_000);
    try {
      const res = await fetch(this.server + path, { ...init, headers, credentials: "omit", cache: "no-store", redirect: "error", signal: ctl.signal });
      const body = res.headers.get("content-type")?.includes("application/json") ? await res.json() : null;
      return { status: res.status, body };
    } finally {
      clearTimeout(timer);
    }
  }
  private async ok(path: string, init?: RequestInit): Promise<unknown> {
    const { status, body } = await this.call(path, init);
    if (status < 200 || status > 299) throw new ApiError(status, isObj(body) && typeof body.error === "string" ? body.error : `HTTP ${status}`);
    return body;
  }
  private json(body: unknown): RequestInit {
    return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  }

  async pairStart(challenge: string): Promise<PairStart> {
    return asPairStart(await this.ok("/api/ext/pair/start", this.json({ clientName: "Stash House Saver", browser: "chrome", challenge })));
  }
  /** null while pending; throws ApiError(410) when denied, expired or already used. */
  async pairPoll(pairId: string, verifier: string): Promise<PairToken | null> {
    const { status, body } = await this.call("/api/ext/pair/poll", this.json({ pairId, verifier }));
    if (status === 202) return null;
    if (status === 200) return asPairToken(body);
    throw new ApiError(status, isObj(body) && typeof body.error === "string" ? body.error : `HTTP ${status}`);
  }
  async me(): Promise<{ expiresAt: string }> {
    const b = await this.ok("/api/ext/me");
    if (!isObj(b)) throw new ApiError(0, "bad response");
    return { expiresAt: str(b, "expiresAt") };
  }
  async boards(q = ""): Promise<BoardRef[]> {
    return asBoards(await this.ok(`/api/ext/boards${q ? `?q=${encodeURIComponent(q)}` : ""}`));
  }
  async createBoard(title: string): Promise<BoardRef> {
    return asBoard(await this.ok("/api/ext/boards", this.json({ title })));
  }
  async save(meta: SaveMeta, file: Blob | null): Promise<SavedItem> {
    const form = new FormData();
    form.set("meta", JSON.stringify(fitMeta(meta)));
    if (file) form.set("file", file, "asset");
    return asSaved(await this.ok("/api/ext/saves", { method: "POST", body: form, headers: { [REPLAY_HEADER]: meta.clientSaveId } }));
  }
  /**
   * End a pending pairing on the server (Cancel), proven with the verifier like a poll. True when the server closed
   * it or it was already gone (a JSON 404 or 410); false when this server has no cancel route (an HTML 404 or a 405:
   * an older server, where the request still expires on its own in 5 minutes).
   */
  async pairCancel(pairId: string, verifier: string): Promise<boolean> {
    const { status, body } = await this.call("/api/ext/pair/cancel", this.json({ pairId, verifier }));
    if (status === 200 || status === 410 || (status === 404 && isObj(body))) return true;
    if (status === 404 || status === 405) return false;
    throw new ApiError(status, isObj(body) && typeof body.error === "string" ? body.error : `HTTP ${status}`);
  }
  /** Revoke this client's own token on the server (Unpair). */
  async revokeSelf(): Promise<void> {
    await this.ok("/api/ext/me/revoke", { method: "POST" });
  }
  /** A cover image from this server (`coverPath` paths only), with no token, no redirects and a byte cap. */
  async media(path: string, max: number): Promise<Blob> {
    if (!/^\/media\/(library|store)\//.test(path)) throw new ApiError(0, "Not a media path");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30_000);
    try {
      const res = await fetch(this.server + path, { credentials: "omit", cache: "no-store", redirect: "error", signal: ctl.signal });
      if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
      // The same capped stream reader as page media: nothing past `max` is read (no res.blob() first).
      return await readCapped(res, max, ctl);
    } catch (e) {
      if (e instanceof BodyTooLarge) throw new ApiError(0, "Cover is too large");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  async recent(limit = 12): Promise<SavedItem[]> {
    return asRecent(await this.ok(`/api/ext/saves/recent?limit=${limit}`));
  }
}
