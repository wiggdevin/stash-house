import { BodyTooLarge, readCapped } from "./media.ts";

interface PairStart { pairId: string; userCode: string; approveUrl: string; expiresAt: string; }
export interface PairToken { token: string; tokenId: string; scopes: string[]; expiresAt: string; }
export interface BoardRef { id: string; title: string; count: number; }
export interface SavedItem { id: string; kind: string; title: string; createdAt: string; rights: { basis: string }; sourceUrl: string | null; cover: string | null; }

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (o: Obj, k: string): string => {
  const v = o[k];
  if (typeof v !== "string") throw new ApiError(0, `bad response: ${k}`);
  return v;
};

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const apiFail = (status: number, body: unknown) => new ApiError(status, isObj(body) && typeof body.error === "string" ? body.error : `HTTP ${status}`);

export function asPairStart(v: unknown): PairStart {
  if (!isObj(v)) throw new ApiError(0, "bad response");
  const out = { pairId: str(v, "pairId"), userCode: str(v, "userCode"), approveUrl: str(v, "approveUrl"), expiresAt: str(v, "expiresAt") };
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(out.userCode)) throw new ApiError(0, "bad response: userCode");
  if (!out.pairId) throw new ApiError(0, "bad response: pairId");
  if (!Number.isFinite(Date.parse(out.expiresAt))) throw new ApiError(0, "bad response: expiresAt");
  return out;
}

export function asPairToken(v: unknown): PairToken {
  if (!isObj(v)) throw new ApiError(0, "bad response");
  const token = str(v, "token");
  if (!/^shx_[A-Za-z0-9_-]{43}$/.test(token)) throw new ApiError(0, "bad response: token");
  if (!Array.isArray(v.scopes) || !v.scopes.every((s) => typeof s === "string")) throw new ApiError(0, "bad response: scopes");
  return { token, tokenId: str(v, "tokenId"), scopes: v.scopes as string[], expiresAt: str(v, "expiresAt") };
}

function asBoards(v: unknown): BoardRef[] {
  if (!isObj(v) || !Array.isArray(v.boards)) throw new ApiError(0, "bad response: boards");
  return v.boards.map((b) => {
    if (!isObj(b)) throw new ApiError(0, "bad response: board");
    return { id: str(b, "id"), title: str(b, "title"), count: typeof b.count === "number" ? b.count : 0 };
  });
}

function asItem(v: unknown): SavedItem {
  if (!isObj(v)) throw new ApiError(0, "bad response: item");
  if (!isObj(v.rights) || typeof v.rights.basis !== "string") throw new ApiError(0, "bad response: rights");
  return {
    id: str(v, "id"),
    kind: str(v, "kind"),
    title: str(v, "title"),
    createdAt: str(v, "createdAt"),
    rights: { basis: v.rights.basis },
    sourceUrl: isObj(v.provenance) && typeof v.provenance.sourceUrl === "string" ? v.provenance.sourceUrl : null,
    cover: coverPath(v),
  };
}

export function coverPath(item: unknown): string | null {
  if (!isObj(item)) return null;
  const ref = (m: unknown) => (isObj(m) && (m.root === "library" || m.root === "store") && typeof m.path === "string" && m.path && !m.path.split("/").includes("..") ? `/media/${m.root}/${m.path.split("/").map(encodeURIComponent).join("/")}` : null);
  const own = isObj(item.cover) ? ref(item.cover.media) : null;
  if (own) return own;
  const list = Array.isArray(item.assets) ? item.assets.filter(isObj) : [];
  for (const a of [...list.filter((a) => a.role === "cover"), ...list]) {
    const p = a.kind === "image" || a.kind === "gif" ? ref(a.media) : ref(a.poster);
    if (p) return p;
  }
  return null;
}

export function asRecent(v: unknown): SavedItem[] {
  if (!isObj(v) || !Array.isArray(v.items)) throw new ApiError(0, "bad response: items");
  return v.items.map(asItem);
}

export const SERVER_FORMS = "http://127.0.0.1:<port>, http://localhost:<port> or https://<your server>";
export const BAD_SERVER = `Server must be ${SERVER_FORMS}`;
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function checkServer(raw: string): { origin: string } | { error: string } {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return { error: BAD_SERVER }; }
  if (u.username || u.password) return { error: BAD_SERVER };
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return { origin: u.origin };
  if (u.protocol !== "https:") return { error: BAD_SERVER };
  const host = u.hostname;
  if (host.startsWith("[") || /^[0-9.]+$/.test(host)) return { error: "Use your server's name, not an IP address: an https team address is a name." };
  if (host === "localhost" || host.endsWith(".localhost")) return { error: "Use your server's name, not localhost: an https team address is a name. For this computer, use http://localhost." };
  if (host.endsWith(".")) return { error: "Remove the dot at the end of the address." };
  if (u.port === "0") return { error: "The port must be 1 to 65535." };
  return DNS_NAME.test(host) ? { origin: u.origin } : { error: BAD_SERVER };
}

export function normalServerUrl(raw: string): string | null {
  const c = checkServer(raw);
  return "origin" in c ? c.origin : null;
}

export type SaveMethod = "menu" | "panel" | "hover" | "capture-visible" | "capture-full" | "capture-region";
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

const LINK_TOO_LONG = "This address is longer than 2,048 characters, so Stash House cannot keep it as a link";

export function fitMeta(m: SaveMeta): SaveMeta {
  const target = m.assetUrl !== undefined && /^https?:/.test(m.assetUrl) ? m.assetUrl : m.pageUrl;
  if (m.kind === "link" && target.length > 2048) throw new Error(LINK_TOO_LONG);
  const out: SaveMeta = { ...m, pageTitle: m.pageTitle.slice(0, 200) };
  if (m.alt !== undefined) out.alt = m.alt.slice(0, 500);
  for (const k of ["width", "height"] as const) {
    const n = m[k];
    if (n === undefined || !Number.isInteger(n) || n <= 0 || n > 100_000) delete out[k];
  }
  if (m.assetUrl !== undefined && (m.assetUrl.length > 2048 || !/^https?:/.test(m.assetUrl))) delete out.assetUrl;
  if (m.pageUrl.length > 2048) out.pageUrl = fitUrl(m.pageUrl);
  return out;
}

function fitUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    if (u.href.length <= 2048) return u.href;
    u.search = "";
    return u.href.length <= 2048 ? u.href : `${u.origin}/`;
  } catch { return url; }
}

export class Client {
  readonly server: string;
  private readonly token: string | null;
  constructor(server: string, token: string | null) { this.server = server; this.token = token; }

  private async call(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30_000);
    try {
      const res = await fetch(this.server + path, { ...init, headers, credentials: "omit", cache: "no-store", redirect: "error", signal: ctl.signal });
      return { status: res.status, body: res.headers.get("content-type")?.includes("application/json") ? await res.json() : null };
    } finally { clearTimeout(timer); }
  }
  private async ok(path: string, init?: RequestInit): Promise<unknown> {
    const { status, body } = await this.call(path, init);
    if (status < 200 || status > 299) throw apiFail(status, body);
    return body;
  }
  private json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  async pairStart(challenge: string): Promise<PairStart> {
    return asPairStart(await this.ok("/api/ext/pair/start", this.json({ clientName: "Stash House Saver", browser: "chrome", challenge })));
  }
  async pairPoll(pairId: string, verifier: string): Promise<PairToken | null> {
    const { status, body } = await this.call("/api/ext/pair/poll", this.json({ pairId, verifier }));
    if (status === 202) return null;
    if (status === 200) return asPairToken(body);
    throw apiFail(status, body);
  }
  async me(): Promise<{ expiresAt: string }> {
    const b = await this.ok("/api/ext/me");
    if (!isObj(b)) throw new ApiError(0, "bad response");
    return { expiresAt: str(b, "expiresAt") };
  }
  async boards(q = ""): Promise<BoardRef[]> { return asBoards(await this.ok(`/api/ext/boards${q ? `?q=${encodeURIComponent(q)}` : ""}`)); }
  async createBoard(title: string): Promise<BoardRef> {
    const b = await this.ok("/api/ext/boards", this.json({ title }));
    if (!isObj(b)) throw new ApiError(0, "bad response");
    return asBoards({ boards: [b.board] })[0]!;
  }
  async save(meta: SaveMeta, file: Blob | null): Promise<SavedItem> {
    const form = new FormData();
    form.set("meta", JSON.stringify(fitMeta(meta)));
    if (file) form.set("file", file, "asset");
    const b = await this.ok("/api/ext/saves", { method: "POST", body: form, headers: { [REPLAY_HEADER]: meta.clientSaveId } });
    if (!isObj(b)) throw new ApiError(0, "bad response");
    return asItem(b.item);
  }
  async pairCancel(pairId: string, verifier: string): Promise<boolean> {
    const { status, body } = await this.call("/api/ext/pair/cancel", this.json({ pairId, verifier }));
    if (status === 200 || status === 410 || (status === 404 && isObj(body))) return true;
    if (status === 404 || status === 405) return false;
    throw apiFail(status, body);
  }
  async revokeSelf(): Promise<void> { await this.ok("/api/ext/me/revoke", { method: "POST" }); }
  async cover(itemId: string, max: number): Promise<Blob> {
    if (typeof itemId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(itemId)) throw new ApiError(0, "Not an item id");
    if (!this.token) throw new ApiError(401, "Not paired");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 30_000);
    try {
      const res = await fetch(this.server + `/api/ext/saves/${itemId}/cover`, { headers: { authorization: `Bearer ${this.token}` }, credentials: "omit", cache: "no-store", redirect: "error", signal: ctl.signal });
      if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
      if (!/^image\/(jpeg|png|webp|gif|avif)$/i.test(res.headers.get("content-type") ?? "")) {
        ctl.abort();
        await res.body?.cancel().catch(() => undefined);
        throw new ApiError(0, "Not a cover image");
      }
      return await readCapped(res, max, ctl);
    } catch (e) {
      if (e instanceof BodyTooLarge) throw new ApiError(0, "Cover is too large");
      throw e;
    } finally { clearTimeout(timer); }
  }
  async recent(limit = 12): Promise<SavedItem[]> { return asRecent(await this.ok(`/api/ext/saves/recent?limit=${limit}`)); }
}
