import { stripFailureMarker } from "@stash/schema";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCanvasDoc, createFrame, LOCAL, setFrameMake } from "@stash/doc";
import type { AgentContext, AgentScope, SiteReadThemed } from "@stash/schema";
import { expect } from "vitest";
import type { Doc } from "yjs";
import { readConfig, type AgentMcpConfig } from "../src/config";
import { buildServer } from "../src/mcp-main";
import type { CanvasPeerManager } from "../src/peer-manager";
import { UNTRUSTED_PREFIX, type ToolContext } from "../src/tools";

export const MAKE_D = "m_" + "d".repeat(32);
export const MAKE_E = "m_" + "e".repeat(32);
export const NOW = "2026-12-09T00:00:00.000Z";
export const TINY_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");
export const BASE_ENV = {
  STASH_API: "http://127.0.0.1:5346/api",
  STASH_SYNC: "ws://127.0.0.1:5347",
  STASH_AGENT_NAME: "chat",
  STASH_AGENT_SCOPE: JSON.stringify({ type: "canvas", canvasId: "main" }),
  STASH_AGENT_CONTEXT: JSON.stringify({ surface: "canvas", selectedNodeIds: [], itemIds: [] }),
  STASH_AGENT_RUN: "r_" + "c".repeat(32),
};

export const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export const parseUntrusted = (s: unknown, maxBytes?: number) => {
  const t = String(s);
  expect(t.startsWith(UNTRUSTED_PREFIX + "\n")).toBe(true);
  if (maxBytes !== undefined) expect(Buffer.byteLength(t)).toBeLessThanOrEqual(maxBytes);
  return JSON.parse(t.slice(UNTRUSTED_PREFIX.length + 1));
};

export type ApiCall = { path: string; method: string; body: any };
export type RouteFn = (c: ApiCall) => [number, unknown];
/** POST /agent/undo storing a remove_nodes record, answered the way the undo route answers. */
export const UNDO_RECORD_ROUTES: Record<string, RouteFn> = {
  "POST /agent/undo": (c) => [200, { ok: true, recorded: true, runId: BASE_ENV.STASH_AGENT_RUN, canvasId: c.body?.record?.canvasId, pending: 1 }],
};

export function makeTestCtx(opts: {
  canvas?: Doc | null;
  selected?: string[];
  itemIds?: string[];
  context?: Partial<AgentContext>;
  scope?: AgentScope;
  agentName?: string;
  mode?: "open" | "google";
  tools?: readonly string[] | null;
  allowGeneration?: boolean;
  maxGenerations?: number;
  maxRemovals?: number;
  maxCalls?: number;
  grantFrameIds?: readonly string[];
  fenceFrameId?: string;
  outsideAgent?: boolean;
  ownerAutonomy?: boolean;
  maxCardCanvasBytes?: number;
  peerManager?: CanvasPeerManager;
  routes?: Record<string, RouteFn>;
  during?: (c: ApiCall) => void;
  api?: ToolContext["api"];
  flush?: () => Promise<void>;
  ready?: () => Promise<void>;
  exactPath?: boolean;
} = {}) {
  const calls: ApiCall[] = [];
  const context: AgentContext = { surface: "canvas", selectedNodeIds: opts.selected ?? [], itemIds: opts.itemIds ?? [], ...opts.context };
  const baseCfg = readConfig({
    ...BASE_ENV,
    ...(opts.agentName ? { STASH_AGENT_NAME: opts.agentName } : {}),
    ...(opts.scope ? { STASH_AGENT_SCOPE: JSON.stringify(opts.scope) } : {}),
    ...(opts.allowGeneration ? { STASH_AGENT_ALLOW_GENERATE: "1" } : {}),
    ...(opts.maxGenerations !== undefined ? { STASH_AGENT_MAX_GENERATE: String(opts.maxGenerations) } : {}),
    ...(opts.maxRemovals !== undefined ? { STASH_AGENT_MAX_REMOVE: String(opts.maxRemovals) } : {}),
    ...(opts.maxCalls !== undefined ? { STASH_AGENT_MAX_CALLS: String(opts.maxCalls) } : {}),
  });
  const config: AgentMcpConfig = {
    ...baseCfg,
    context,
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.tools !== undefined ? { tools: opts.tools === null ? null : new Set(opts.tools) } : {}),
    ...(opts.grantFrameIds ? { grantFrameIds: opts.grantFrameIds } : {}),
    ...(opts.fenceFrameId ? { fenceFrameId: opts.fenceFrameId } : {}),
    ...(opts.outsideAgent !== undefined ? { outsideAgent: opts.outsideAgent } : {}),
    ...(opts.ownerAutonomy !== undefined ? { ownerAutonomy: opts.ownerAutonomy } : {}),
    ...(opts.maxCardCanvasBytes !== undefined ? { maxCardCanvasBytes: opts.maxCardCanvasBytes } : {}),
  };
  const ctx: ToolContext = {
    config,
    canvas: opts.canvas === undefined ? createCanvasDoc() : opts.canvas,
    ...(opts.peerManager ? { peerManager: opts.peerManager } : {}),
    budget: { generations: 0, removals: 0, views: 0 },
    jobs: new Set(),
    ...(opts.flush ? { flush: opts.flush } : {}),
    ...(opts.ready ? { ready: opts.ready } : {}),
    api: opts.api ?? (async (path, init) => {
      const c: ApiCall = { path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(c);
      opts.during?.(c);
      const key = `${c.method} ${opts.exactPath ? path : path.split("?")[0]}`;
      const r = opts.routes?.[key] ?? opts.routes?.[`${c.method} ${path}`];
      if (!r) return jsonRes(404, { error: "not found" });
      return jsonRes(...r(c));
    }),
  };
  return { ctx, calls };
}

export async function withMcpClient<T>(ctx: ToolContext, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = buildServer(ctx);
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try { return await fn(client); } finally { await Promise.all([client.close(), server.close()]); }
}

/** The failure text without the log's trailing marker line, which only the telemetry assertions care about. */
export async function callMcpTool(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  const res = await callMcpRaw(ctx, name, args);
  return { ...res, text: stripFailureMarker(res.text) };
}

export async function callMcpRaw(ctx: ToolContext, name: string, args: Record<string, unknown>) {
  return withMcpClient(ctx, async (client) => {
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
    return { isError: res.isError === true, text: res.content.map((c) => c.text ?? "").join("\n") };
  });
}

export const SITE_PAGE = { path: "index", title: "Home", file: "index.html" };
export const siteVersion = (rev: number, kind = rev === 1 ? "build" : "edit", pages = [SITE_PAGE]) => ({
  rev, kind, createdAt: NOW, note: kind === "build" ? `Built ${pages.length} page${pages.length === 1 ? "" : "s"}` : "Edited 1 text",
  pages, bytes: 10, fromRev: null, warnings: [], source: kind === "build" ? "spec" : null,
});
export const siteState = (o: { rev?: number; canvasId?: string; frameId?: string; makeId?: string; pages?: typeof SITE_PAGE[]; spec?: unknown; versions?: unknown[] } = {}) => {
  const rev = o.rev ?? 1, pages = o.pages ?? [SITE_PAGE];
  return {
    makeId: o.makeId ?? MAKE_D, title: "Drop", canvasId: o.canvasId ?? "main", frameId: o.frameId ?? "f", rev,
    pages: rev === 0 ? [] : pages, versions: o.versions ?? (rev === 0 ? [] : [siteVersion(rev, "build", pages)]), spec: o.spec ?? null, lastExport: null,
  };
};
export const siteMake = (frameId: string, makeId = MAKE_D, rev = 0) => ({
  id: makeId, canvasId: "main", frameId, makeType: "site", title: "Drop", status: "draft", itemId: null, rev, outputs: [], madeFrom: [], spec: null, createdAt: NOW, updatedAt: NOW,
});
export const makeSiteFrame = (doc = createCanvasDoc(), makeId: string | null = MAKE_D, name = "Drop", by: "local-user" | "agent:chat" = LOCAL) => {
  const frame = createFrame(doc, { makeType: "site", presetId: "site-desktop", name, x: 0, y: 0 }, by);
  if (makeId) setFrameMake(doc, frame, makeId, by);
  return { doc, frame };
};
export const siteRead = (over: Partial<SiteReadThemed> = {}): SiteReadThemed => ({
  makeId: MAKE_D, rev: 3, title: "Drop",
  pages: [{ path: "index", title: "Home", sections: [{ key: "hero", name: "Hero" }] }],
  fragments: [{ page: "index", part: "section", key: "hero", name: "Hero", elements: [{ stashId: "s0001", tag: "h1", text: "Hi", href: null, alt: null }] }],
  theme: { palette: [], fonts: [], colors: [], named: [] },
  ...over,
});
