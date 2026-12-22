import { BodyTooLarge, readCapped } from "./media.ts";

interface PairStart { pairId: string; userCode: string; approveUrl: string; expiresAt: string }
export interface PairToken { token: string; tokenId: string; scopes: string[]; expiresAt: string }
export interface BoardRef { id: string; title: string; count: number }
export interface SavedItem { id: string; kind: string; title: string; createdAt: string; rights: { basis: string }; sourceUrl: string | null; cover: string | null }
export type SaveMethod = "menu" | "panel" | "hover" | "capture-visible" | "capture-full" | "capture-region";
export interface SaveMeta {
  kind: "image" | "video" | "link"; pageUrl: string; pageTitle: string; assetUrl?: string; alt?: string;
  width?: number; height?: number; boardId?: string; method: SaveMethod; clientSaveId: string; extVersion: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (k?: string) => new ApiError(0, k ? `bad response: ${k}` : "bad response");
const obj = (v: unknown, k?: string): Obj => { if (!isObj(v)) throw bad(k); return v; };
const str = (o: Obj, k: string): string => { if (typeof o[k] !== "string") throw bad(k); return o[k] as string; };

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const apiFail = (status: number, body: unknown) => new ApiError(status, isObj(body) && typeof body.error === "string" ? body.error : `HTTP ${status}`);

export function asPairStart(v: unknown): PairStart {
  const o = obj(v), out = { pairId: str(o, "pairId"), userCode: str(o, "userCode"), approveUrl: str(o, "approveUrl"), expiresAt: str(o, "expiresAt") };
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(out.userCode)) throw bad("userCode");
  if (!out.pairId) throw bad("pairId");
  if (!Number.isFinite(Date.parse(out.expiresAt))) throw bad("expiresAt");
  return out;
}
export function asPairToken(v: unknown): PairToken {
  const o = obj(v), token = str(o, "token");
  if (!/^shx_[A-Za-z0-9_-]{43}$/.test(token)) throw bad("token");
  if (!Array.isArray(o.scopes) || !o.scopes.every((s) => typeof s === "string")) throw bad("scopes");
  return { token, tokenId: str(o, "tokenId"), scopes: o.scopes as string[], expiresAt: str(o, "expiresAt") };
}
function asBoards(v: unknown): BoardRef[] {
  const o = obj(v, "boards");
  if (!Array.isArray(o.boards)) throw bad("boards");
  return o.boards.map((b) => { const x = obj(b, "board"); return { id: str(x, "id"), title: str(x, "title"), count: typeof x.count === "number" ? x.count : 0 }; });
}
function asItem(v: unknown): SavedItem {
  const o = obj(v, "item");
  if (!isObj(o.rights) || typeof o.rights.basis !== "string") throw bad("rights");
  return {
    id: str(o, "id"), kind: str(o, "kind"), title: str(o, "title"), createdAt: str(o, "createdAt"), rights: { basis: o.rights.basis },
    sourceUrl: isObj(o.provenance) && typeof o.provenance.sourceUrl === "string" ? o.provenance.sourceUrl : null, cover: coverPath(o),
  };
}
export function coverPath(item: unknown): string | null {
  if (!isObj(item)) return null;
  const ref = (m: unknown) =>
    isObj(m) && (m.root === "library" || m.root === "store") && typeof m.path === "string" && m.path && !m.path.split("/").includes("..")
      ? `/media/${m.root}/${m.path.split("/").map(encodeURIComponent).join("/")}` : null;
  const own = isObj(item.cover) ? ref(item.cover.media) : null;
  if (own) return own;
  const list = Array.isArray(item.assets) ? item.assets.filter(isObj) : [];
  for (const a of [...list.filter((a) => a.role === "cover"), ...list]) { const p = a.kind === "image" || a.kind === "gif" ? ref(a.media) : ref(a.poster); if (p) return p; }
  return null;
}
export function asRecent(v: unknown): SavedItem[] {
  const o = obj(v, "items");
  if (!Array.isArray(o.items)) throw bad("items");
  return o.items.map(asItem);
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
export const normalServerUrl = (raw: string): string | null => { const c = checkServer(raw); return "origin" in c ? c.origin : null; };
export const REPLAY_HEADER = "x-stash-client-save-id";

export function fitMeta(m: SaveMeta): SaveMeta {
  const target = m.assetUrl !== undefined && /^https?:/.test(m.assetUrl) ? m.assetUrl : m.pageUrl;
  if (m.kind === "link" && target.length > 2048) throw new Error("This address is longer than 2,048 characters, so Stash House cannot keep it as a link");
  const out: SaveMeta = { ...m, pageTitle: m.pageTitle.slice(0, 200) };
  if (m.alt !== undefined) out.alt = m.alt.slice(0, 500);
  for (const k of ["width", "height"] as const) if (!Number.isInteger(m[k]) || m[k]! <= 0 || m[k]! > 100_000) delete out[k];
  if (m.assetUrl !== undefined && (m.assetUrl.length > 2048 || !/^https?:/.test(m.assetUrl))) delete out.assetUrl;
  if (m.pageUrl.length > 2048) {
    try { const u = new URL(m.pageUrl); u.hash = ""; out.pageUrl = u.href.length <= 2048 ? u.href : ((u.search = ""), u.href.length <= 2048 ? u.href : `${u.origin}/`); } catch { /* keep */ }
  }
  return out;
}

export class Client {
  readonly server: string;
  private readonly token: string | null;
  constructor(server: string, token: string | null) { this.server = server; this.token = token; }
  private async req<T>(path: string, init: RequestInit, handle: (res: Response, ctl: AbortController) => Promise<T>): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) headers.set("authorization", `Bearer ${this.token}`);
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30_000);
    try { return await handle(await fetch(this.server + path, { ...init, headers, credentials: "omit", cache: "no-store", redirect: "error", signal: ctl.signal }), ctl); }
    finally { clearTimeout(timer); }
  }
  private call = (path: string, init: RequestInit = {}) => this.req(path, init, async (res) => ({ status: res.status, body: res.headers.get("content-type")?.includes("application/json") ? await res.json() : null }));
  private async ok(path: string, init?: RequestInit) { const { status, body } = await this.call(path, init); if (status < 200 || status > 299) throw apiFail(status, body); return body; }
  private json = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  pairStart = async (challenge: string) => asPairStart(await this.ok("/api/ext/pair/start", this.json({ clientName: "Stash House Saver", browser: "chrome", challenge })));
  async pairPoll(pairId: string, verifier: string): Promise<PairToken | null> {
    const { status, body } = await this.call("/api/ext/pair/poll", this.json({ pairId, verifier }));
    if (status === 202) return null; if (status === 200) return asPairToken(body); throw apiFail(status, body);
  }
  me = async () => ({ expiresAt: str(obj(await this.ok("/api/ext/me")), "expiresAt") });
  boards = async (q = "") => asBoards(await this.ok(`/api/ext/boards${q ? `?q=${encodeURIComponent(q)}` : ""}`));
  createBoard = async (title: string) => asBoards({ boards: [obj(await this.ok("/api/ext/boards", this.json({ title }))).board] })[0]!;
  async save(meta: SaveMeta, file: Blob | null): Promise<SavedItem> {
    const form = new FormData(); form.set("meta", JSON.stringify(fitMeta(meta)));
    if (file) form.set("file", file, "asset");
    return asItem(obj(await this.ok("/api/ext/saves", { method: "POST", body: form, headers: { [REPLAY_HEADER]: meta.clientSaveId } })).item);
  }
  async pairCancel(pairId: string, verifier: string): Promise<boolean> {
    const { status, body } = await this.call("/api/ext/pair/cancel", this.json({ pairId, verifier }));
    if (status === 200 || status === 410 || (status === 404 && isObj(body))) return true;
    if (status === 404 || status === 405) return false;
    throw apiFail(status, body);
  }
  revokeSelf = async () => void (await this.ok("/api/ext/me/revoke", { method: "POST" }));
  async cover(itemId: string, max: number): Promise<Blob> {
    if (typeof itemId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(itemId)) throw new ApiError(0, "Not an item id");
    if (!this.token) throw new ApiError(401, "Not paired");
    try {
      return await this.req(`/api/ext/saves/${itemId}/cover`, {}, async (res, ctl) => {
        if (!res.ok) throw new ApiError(res.status, `HTTP ${res.status}`);
        if (!/^image\/(jpeg|png|webp|gif|avif)$/i.test(res.headers.get("content-type") ?? "")) { ctl.abort(); await res.body?.cancel().catch(() => undefined); throw new ApiError(0, "Not a cover image"); }
        return readCapped(res, max, ctl);
      });
    } catch (e) { if (e instanceof BodyTooLarge) throw new ApiError(0, "Cover is too large"); throw e; }
  }
  /** Holds an image for one search and answers its opaque handle. Never an item: nothing is added to the library. */
  async imageQuery(file: Blob, type: string): Promise<string> {
    const body = await this.ok("/api/ext/image-queries", { method: "POST", headers: { "content-type": type }, body: file });
    const id = str(obj(body), "imageQueryId");
    if (!/^iq_[0-9a-f]{48}$/.test(id)) throw bad("imageQueryId");
    return id;
  }
  recent = async (limit = 12) => asRecent(await this.ok(`/api/ext/saves/recent?limit=${limit}`));
}
