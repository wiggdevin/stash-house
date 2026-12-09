/**
 * Agent UI test helpers (owner: Agent-B): recorded NDJSON fixtures, a chunked or held-open NDJSON body, and a
 * routing fetch mock. No test here reaches a real route, model or provider.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { GenEstimate, GenJob } from "@stash/schema";
import { vi } from "vitest";
import { MOCK_TABLE, publicOptions } from "@/agent-server/providers/options";

/** GET /api/generate/options as the mock provider answers it (every mockFetch serves it unless a test routes it). */
export const MOCK_OPTIONS = publicOptions(MOCK_TABLE, true);

/** Vitest runs from apps/web (jsdom rewrites import.meta.url, so resolve from the project root). */
export const fixture = (name: string) => readFileSync(resolve(process.cwd(), "test/agent/ui/fixtures", name), "utf8");

/** A body that sends `text` in fixed-size chunks, so lines split across reads. */
export function chunkedBody(text: string, size = 7): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i >= bytes.length) return c.close();
      c.enqueue(bytes.slice(i, i + size));
      i += size;
    },
  });
}

/** A body the test feeds by hand; it closes only when `close()` is called (or never). */
export function controlledBody() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    body,
    push: (line: string) => ctl.enqueue(enc.encode(line.endsWith("\n") ? line : `${line}\n`)),
    close: () => ctl.close(),
    get cancelled() {
      return cancelled;
    },
  };
}

export const ndjson = (body: ReadableStream<Uint8Array> | string, status = 200) =>
  new Response(typeof body === "string" ? chunkedBody(body) : body, { status, headers: { "content-type": "application/x-ndjson" } });

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export interface Call {
  url: string;
  method: string;
  body: unknown;
  signal: AbortSignal | null;
}

type Route = (call: Call) => Response | Promise<Response>;

/** Install a fetch mock that answers by "METHOD path" (path without query) and records every call. */
export function mockFetch(routes: Record<string, Route>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    const call: Call = { url, method, body, signal: init?.signal ?? null };
    calls.push(call);
    const path = url.split("?")[0]!;
    if (!routes[`${method} ${path}`] && method === "GET" && path === "/api/generate/options") return json({ options: MOCK_OPTIONS });
    const route = routes[`${method} ${path}`] ?? Object.entries(routes).find(([k]) => k.endsWith("*") && `${method} ${path}`.startsWith(k.slice(0, -1)))?.[1];
    if (!route) return json({ error: "not found" }, 404);
    return route(call);
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls, find: (method: string, path: string) => calls.filter((c) => c.method === method && c.url.split("?")[0] === path) };
}

export const CONV = "c_0123456789abcdef0123456789abcdef";
export const JOB_ID = "g_fedcba9876543210fedcba9876543210";
export const ITEM_ID = "u_00112233445566778899aabbccddeeff";

export function estimateOf(over: Partial<GenEstimate> = {}): GenEstimate {
  return {
    provider: "mock",
    model: "mock-image",
    aspect: "1:1",
    credits: 2,
    spentToday: 5,
    dailyCap: 20,
    allowed: true,
    reason: null,
    sendsMedia: [],
    ...over,
  };
}

export function jobOf(over: Partial<GenJob> = {}): GenJob {
  return {
    id: JOB_ID,
    status: "initiated",
    mode: "generate",
    provider: "mock",
    model: "mock-image",
    aspect: "1:1",
    prompt: "a red chair",
    sources: [],
    credits: 2,
    itemId: ITEM_ID,
    canvasId: null,
    nodeId: null,
    requestedBy: "user",
    errorCode: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T10:00:00.000Z",
    ...over,
  };
}
