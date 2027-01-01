import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { applyUpdate, Doc, encodeSnapshot, encodeStateAsUpdate, snapshot } from "yjs";
import type { Rights } from "@stash/schema";

import { UNTRUSTED_PREFIX } from "@stash/agent/tools";
export { UNTRUSTED_PREFIX };
export const REAL_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABsSFBcUERsXFhceHBsgKEIrKCUlKFE6PTBCYFVlZF9VXVtqeJmBanGQc1tdhbWGkJ6jq62rZ4C8ybqmx5moq6T/2wBDARweHigjKE4rK06kbl1upKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKT/wAARCABkAFADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AnATtgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB//Z",
  "base64",
);
export const EMPTY_MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32, 0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76]);
export const jpegOf = (width: number, height: number, pad = 0) =>
  Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03]), Buffer.alloc(pad), Buffer.from([0xff, 0xd9])]);

export const OPEN_RIGHTS: Rights = {
  use: "open-licence", educationalUse: true, commercialUse: true, redistribution: true, licence: "CC-BY-4.0",
  attribution: "Synthetic fixture.", note: "Synthetic fixture.", basis: "synthetic test stamp", setAt: "2026-12-12",
};
export const EDUCATIONAL_RIGHTS: Rights = { ...OPEN_RIGHTS, use: "educational", commercialUse: false, redistribution: false, licence: undefined, basis: "owner stamp" };

export const hexId = (n: number) => n.toString(16).padStart(32, "0");
export const storeFile = (path: string) => join(process.env.STASH_STORE_MEDIA!, "workspaces", "personal", path);
export const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const deferred = <T = void>() => { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
export async function until(cond: () => boolean, what: string, ms = 5000) {
  const t0 = Date.now();
  while (!cond()) { if (Date.now() - t0 > ms) throw new Error("timed out waiting for " + what); await pause(5); }
}
export const revisionOf = (d: Doc) => createHash("sha256").update(encodeSnapshot(snapshot(d))).digest("hex");
export function makeTempLibrary(prefix: string) {
  const lib = mkdtempSync(join(dirname(process.env.STASH_DB!), prefix));
  writeFileSync(join(lib, "library.json"), JSON.stringify({ version: 1, generated: "2026-12-12", boards: [], items: [] }));
  mkdirSync(join(lib, "fonts"), { recursive: true });
  process.env.STASH_DATA_HOME = lib;
  return lib;
}
export function storedDoc(db: unknown, name: string, loadDocState: (db: any, n: string) => Uint8Array | null, updateCount: (db: any, n: string) => number) {
  const st = loadDocState(db, name), d = new Doc();
  if (st) applyUpdate(d, st);
  const out = { revision: revisionOf(d), count: updateCount(db, name) };
  d.destroy();
  return out;
}
export const textOfRpc = (d: Rpc) => d.result?.content?.[0]?.text ?? d.error?.message ?? "";
export function assertDeliveredJpeg(o: ViewOutcome) {
  expect(o.status, o.text).toBe(200); expect(o.isError, o.text).toBeUndefined();
  expect(o.blocks, o.text).toEqual(["text", "image"]); expect(o.meta).toBeDefined(); expect(o.image?.mimeType).toBe("image/jpeg");
}

export type Rpc = {
  result?: {
    instructions?: string;
    tools?: { name: string; description?: string }[];
    isError?: boolean;
    content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  };
  error?: { code: number; message: string };
};
export type ViewOutcome<M = Record<string, any>> = {
  status: number; refusal?: string; revision?: string; meta?: M; image?: { data: string; mimeType: string };
  text: string; isError?: boolean; blocks: string[]; body?: Record<string, unknown>; rpcError?: { code: number; message: string };
};

export function makeConnectApi(deps: { GET: (r: Request) => Response; POST: (r: Request) => Promise<Response>; mcp: (r: Request) => Promise<Response>; origin: string }) {
  const url = deps.origin + "/api/agent/connect", mcpUrl = url + "/mcp";
  const req = (body?: unknown, headers: Record<string, string> = {}, target = url, signal?: AbortSignal) =>
    new Request(target, {
      ...(body === undefined ? {} : { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }),
      signal, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    });
  const session = () => deps.GET(req()).headers.get("set-cookie")!.split(";")[0]!;
  const owner = (cookie: string, body: unknown, signal?: AbortSignal) => deps.POST(req(body, cookie ? { cookie } : {}, url, signal));
  const create = (cookie: string, body: Record<string, unknown>) => owner(cookie, { action: "create", name: "Agent", ...body });
  const revoke = (cookie: string, id: string) => owner(cookie, { action: "revoke", id });
  const listOf = async (cookie: string) => (await (await deps.GET(req(undefined, { cookie }))).json()).connections as Record<string, any>[];
  const mcpReq = (token: string, method: string, params: unknown = {}, signal?: AbortSignal, headers: Record<string, string> = {}, target = mcpUrl) =>
    deps.mcp(req({ jsonrpc: "2.0", id: 1, method, params }, { authorization: "Bearer " + token, ...headers }, target, signal));
  const toolsOf = async (token: string) => ((await (await mcpReq(token, "tools/list", {})).json()) as Rpc).result!.tools!.map((t) => t.name).sort();
  const instructionsOf = async (token: string) =>
    ((await (await mcpReq(token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as Rpc).result!.instructions!;
  const callTool = (token: string, name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
    mcpReq(token, "tools/call", { name, arguments: args }, signal);
  async function readLive<T = any>(token: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await callTool(token, "get_live_canvas", args);
    expect(res.status, res.status === 200 ? "" : await res.clone().text()).toBe(200);
    const d = (await res.json()) as Rpc, t = d.result?.content?.[0]?.text ?? d.error?.message ?? "";
    expect(d.result?.isError, t).not.toBe(true);
    expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
    return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1)) as T;
  }
  async function argsOf(token: string, tabId: string) {
    const t = (await readLive(token, { tabId })).tabs[0]!;
    return { tabId, revision: t.revision as string, cursor: t.cursor as string };
  }
  async function pairObserver(cookie: string, canvasId: string, grant: { pixels?: boolean; motion?: boolean } = {}) {
    const res = await create(cookie, { kind: "observer", scope: { type: "canvas", canvasId }, ...grant });
    expect(res.status, await res.clone().text()).toBe(200);
    const d = await res.json();
    return { token: d.token as string, id: d.connection.id as string, connection: d.connection as Record<string, any> };
  }
  return { url, mcpUrl, req, session, owner, create, revoke, listOf, mcpReq, toolsOf, instructionsOf, callTool, readLive, argsOf, pairObserver };
}

export async function parseOutcome<M = Record<string, any>>(res: Response): Promise<ViewOutcome<M>> {
  if (res.status !== 200) return { status: res.status, text: await res.text(), blocks: [] };
  const d = (await res.json()) as Rpc, content = d.result?.content ?? [];
  const text = content.map((c) => c.text ?? "").join("\n") + (d.error?.message ?? "");
  const image = content.find((c) => c.type === "image");
  const out: ViewOutcome<M> = {
    status: 200, text, blocks: content.map((c) => c.type),
    ...(image ? { image: { data: image.data!, mimeType: image.mimeType! } } : {}),
    ...(d.result?.isError === undefined ? {} : { isError: d.result.isError }),
    ...(d.error ? { rpcError: d.error } : {}),
  };
  const first = content[0]?.text ?? "";
  if (first.startsWith(UNTRUSTED_PREFIX + "\n")) out.meta = JSON.parse(first.slice(UNTRUSTED_PREFIX.length + 1)) as M;
  else if (first.startsWith("{")) {
    const r = JSON.parse(first) as { refusal?: string; revision?: string };
    Object.assign(out, { body: r, refusal: r.refusal, ...(r.revision ? { revision: r.revision } : {}) });
  }
  return out;
}

export function assertRefused(o: ViewOutcome, code: string, map: Record<string, string>, secrets: string[] = [], revision?: string, exact = true) {
  expect(o.status, o.text).toBe(200);
  expect(o.refusal, o.text).toBe(code);
  expect(o.isError, o.text).toBe(true);
  expect(o.blocks, o.text).toEqual(["text"]);
  const message = map[code];
  expect(typeof message, code).toBe("string");
  if (exact) expect(o.body).toEqual({ refusal: code, message, ...(revision ? { revision } : {}) });
  else expect(o.body).toMatchObject({ refusal: code, message });
  expect(o.image).toBeUndefined();
  expect(o.meta).toBeUndefined();
  for (const s of secrets) expect(o.text).not.toContain(s);
}

export function assertGeneric(o: ViewOutcome) {
  expect(o.status, o.text).toBe(200);
  expect(o.isError, o.text).toBe(true);
  expect(o.blocks).toEqual(["text"]);
  expect(o.text).toBe("the selection could not be viewed");
  expect(o.refusal).toBeUndefined();
  expect(o.image).toBeUndefined();
}

export async function replicaOf(hocuspocus: any, withFixtureDoc: any, canvasId: string): Promise<Doc> {
  const u = await withFixtureDoc(hocuspocus, canvasId, (doc: Doc) => encodeStateAsUpdate(doc));
  const d = new Doc(); applyUpdate(d, u); return d;
}

export class LivePublisher {
  readonly tabId = randomUUID();
  seq = 0;
  constructor(
    private readonly post: (cookie: string, body: unknown) => Promise<Response>,
    private readonly rev: (canvasId: string) => Promise<string>,
    readonly cookie: string,
    readonly canvasId: string,
    private readonly defaults: Record<string, unknown> = {},
  ) {}
  async publish(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const revision = (extra.revision as string | undefined) ?? await this.rev(this.canvasId);
    return this.post(this.cookie, { action: "publishLiveCanvas", canvasId: this.canvasId, tabId: this.tabId, seq: ++this.seq, revision, selectedIds, overflow: 0, ...this.defaults, ...extra });
  }
  async ok(selectedIds: string[], extra: Record<string, unknown> = {}) {
    const res = await this.publish(selectedIds, extra);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    return res.json() as Promise<{ accepted: true; cursor: string }>;
  }
}

export function makeObserverOps<
  Obs extends { observed?: { views: unknown[] }; images?: { count: number } },
>(deps: {
  api: Pick<ReturnType<typeof makeConnectApi>, "owner">;
  authenticate: (req: Request, kind: "observer") => Obs;
  sync: {
    hocuspocus: unknown;
    db: unknown;
  };
  withFixtureDoc: (hp: unknown, canvasId: string, fn: (doc: Doc) => unknown) => Promise<unknown>;
  canvasDocName: (ws: string, canvasId: string) => string;
  workspaceId: string;
  loadDocState: (db: unknown, name: string) => Uint8Array | null;
  updateCount: (db: unknown, name: string) => number;
  pixelState: () => unknown;
  observerState: () => unknown;
  heldCount: () => number;
  framePage: (req: Request, ctx: { params: Promise<{ canvasId: string; nodeId: string }> }) => Promise<Response>;
  sheetPage?: () => Promise<(req: Request, ctx: { params: Promise<{ canvasId: string; nodeId: string }> }) => Promise<Response>>;
  pages?: string[];
  onAbort?: () => void;
}) {
  const findObs = (token: string) =>
    deps.authenticate(
      new Request("http://127.0.0.1/", { headers: { authorization: "Bearer " + token } }),
      "observer",
    );
  const fresh = (token: string) => {
    findObs(token).observed!.views = [];
  };
  const countOf = (token: string) => findObs(token).images!.count;
  const revOf = async (id: string) => revisionOf(await replicaOf(deps.sync.hocuspocus, deps.withFixtureDoc, id));
  const pub = (cookie: string, canvasId: string) =>
    new LivePublisher(deps.api.owner, revOf, cookie, canvasId, { focused: true, visible: true });
  const stored = (canvasId: string) =>
    storedDoc(deps.sync.db, deps.canvasDocName(deps.workspaceId, canvasId), deps.loadDocState, deps.updateCount);
  const settled = () => {
    expect(deps.pixelState()).toEqual({ flights: 0, callers: 0 });
    expect(deps.observerState()).toMatchObject({ permits: 0, peers: 0 });
    expect(deps.heldCount()).toBe(0);
  };
  async function screenshot(r: { url: string; width: number; height: number; scale?: number }) {
    const u = new URL(r.url);
    const [, , kind, canvasId, nodeId] = u.pathname.split("/");
    const page = kind === "frame-motion" && deps.sheetPage ? await deps.sheetPage() : deps.framePage;
    const res = await page(new Request(r.url, { headers: { host: u.host } }), {
      params: Promise.resolve({
        canvasId: decodeURIComponent(canvasId!),
        nodeId: decodeURIComponent(nodeId!),
      }),
    });
    expect(res.status).toBe(200);
    if (deps.pages) deps.pages.push(await res.text());
    const scale = r.scale ?? 1;
    return {
      bytes: jpegOf(Math.round(r.width * scale), Math.round(r.height * scale)),
      contentType: "image/jpeg" as const,
      blocked: [] as string[],
    };
  }
  function gated(
    setImpl: (fn: (r: { url: string; width: number; height: number; scale?: number }, d?: { signal?: AbortSignal }) => Promise<{
      bytes: Buffer;
      contentType: "image/jpeg";
      blocked: string[];
    }>) => void,
  ) {
    const g = deferred();
    const seen = { aborted: 0 };
    setImpl((r, d) => new Promise((res, rej) => {
      d?.signal?.addEventListener("abort", () => {
        seen.aborted++;
        rej(new Error("export cancelled"));
      }, { once: true });
      void g.promise.then(() => screenshot(r)).then(res, rej);
    }));
    return { open: g.resolve, seen };
  }
  return { findObs, fresh, countOf, pub, stored, settled, screenshot, gated };
}

export const uploadTail = (text: string) =>
  Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("free" + text)]);

export function makeMediaOps<Rights, Item extends { id: string; kind: string; payload: unknown }>(deps: {
  getStore: () => { putItem(item: Item): Item };
  saveUpload: (bytes: Uint8Array, store: unknown) => { path: string };
  buildUserItem: (input: unknown) => Record<string, unknown>;
  parseCreate: (input: unknown) => unknown;
}) {
  let uploads = 0;
  const upload = (bytes: Uint8Array, unique = false) => {
    const body = unique
      ? Buffer.concat([bytes, uploadTail(String(++uploads).padStart(8, "0"))])
      : bytes;
    return { root: "store" as const, path: deps.saveUpload(body, deps.getStore()).path };
  };
  const putImage = (title: string, rights: Rights, bytes: Uint8Array, width: number, height: number, unique = false) =>
    deps.getStore().putItem({
      ...deps.buildUserItem(deps.parseCreate({
        kind: "image", title, payload: { media: upload(bytes, unique), width, height },
      })),
      rights,
    } as unknown as Item);
  const putVideo = (title: string, rights: Rights, bytes: Uint8Array, poster: Uint8Array, unique = false) =>
    deps.getStore().putItem({
      ...deps.buildUserItem(deps.parseCreate({
        kind: "video", title,
        payload: { media: upload(bytes, unique), poster: upload(poster, unique), width: 64, height: 36 },
      })),
      rights,
    } as unknown as Item);
  const mediaPath = (item: Item) => (item.payload as { media: { path: string } }).media.path;
  const layerOf = (
    item: Item,
    media: unknown = (item.payload as { media: unknown }).media,
    mediaKind: "image" | "video" = "image",
    part: string | null = null,
  ) => ({
    itemId: item.id,
    itemKind: item.kind as Item["kind"],
    part,
    media: media as never,
    mediaKind,
    item: item as never,
  });
  return { upload, putImage, putVideo, mediaPath, layerOf };
}

export type SdkClient = {
  connect(t: unknown): Promise<void>; close(): Promise<void>;
  listTools(): Promise<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown } }[] }>;
  callTool(p: { name: string; arguments: Record<string, unknown> }): Promise<{ isError?: boolean; content: { type: string; text?: string; data?: string; mimeType?: string }[] }>;
};
export async function connectSdkClient(
  mcpUrl: string, token: string,
  routes: { POST: (r: Request) => Response | Promise<Response>; GET: (r: Request) => Response | Promise<Response>; DELETE: (r: Request) => Response | Promise<Response> },
): Promise<SdkClient> {
  const sdk = createRequire(fileURLToPath(new URL("../../../../../packages/agent/package.json", import.meta.url)));
  const { Client } = (await import(sdk.resolve("@modelcontextprotocol/sdk/client/index.js"))) as { Client: new (i: { name: string; version: string }) => SdkClient };
  const { StreamableHTTPClientTransport } = (await import(sdk.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js"))) as {
    StreamableHTTPClientTransport: new (u: URL, o: { requestInit: RequestInit; fetch: (u: string | URL, i?: RequestInit) => Promise<Response> }) => unknown;
  };
  const c = new Client({ name: "synthetic-client", version: "0.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), {
    requestInit: { headers: { authorization: "Bearer " + token } },
    fetch: async (u, init) => { const r = new Request(u, init); return r.method === "POST" ? routes.POST(r) : r.method === "DELETE" ? routes.DELETE(r) : routes.GET(r); },
  }));
  return c;
}
