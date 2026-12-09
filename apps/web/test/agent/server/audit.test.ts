// @vitest-environment node
import { fixtureScope } from "../../fixture-store";
/**
 * Audit 2026-12-08 (docs/qa/2026-12-08/AUDIT.md): unit checks for the fixes that need no live run: the caller check
 * and JSON body rules, provider parsing (credits, poll interval, WebP padding, model allowlist), run-scoped remix
 * sources and abort reasons. Spends nothing.
 */
import { describe, expect, it } from "vitest";
import { firstParams, guarded, isJsonRequest, readJson, rejectForeignCaller } from "@/library/server/http";
import { creditsOf, HIGGSFIELD_IMAGE_MODELS } from "@/agent-server/providers/higgsfield";
import { kiePollMs } from "@/agent-server/providers/kie";
import { abortError, inspectImage, ProviderError } from "@/agent-server/providers/types";
import { checkRunSources, MAX_OPEN_JOBS, startJob } from "@/agent-server/jobs";
import { agentGlobals, type LiveRun } from "@/agent-server/state";

const req = (headers: Record<string, string>, body?: string) =>
  new Request("http://127.0.0.1:5330/api/boards", { method: "POST", headers, body });

describe("caller check", () => {
  it("accepts the app's own origin and refuses other ports, other sites and userinfo", () => {
    expect(rejectForeignCaller(req({ host: "127.0.0.1:5330", origin: "http://127.0.0.1:5330", "sec-fetch-site": "same-origin" }))).toBeNull();
    expect(rejectForeignCaller(req({}))).toBeNull();
    expect(rejectForeignCaller(req({ host: "127.0.0.1:5330", origin: "http://127.0.0.1:3000" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ host: "localhost:5330", origin: "http://127.0.0.1:5330" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ host: "127.0.0.1:5330", "sec-fetch-site": "same-site" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ host: "evil.example@127.0.0.1:5330" }))?.status).toBe(403);
    expect(rejectForeignCaller(req({ host: "127.0.0.1:5330", origin: "http://evil.example@127.0.0.1:5330" }))?.status).toBe(403);
  });
});

describe("JSON bodies", () => {
  it("reads only application/json and only up to the cap", async () => {
    expect(isJsonRequest(req({ "content-type": "application/json; charset=utf-8" }))).toBe(true);
    expect(isJsonRequest(req({ "content-type": "text/plain" }))).toBe(false);
    expect(await readJson(req({ "content-type": "application/json" }, '{"a":1}'))).toEqual({ a: 1 });
    // A cross-site form or text/plain post (no preflight) is never parsed.
    expect(await readJson(req({ "content-type": "text/plain" }, '{"a":1}'))).toBeNull();
    expect(await readJson(req({ "content-type": "application/json" }, JSON.stringify({ s: "x".repeat(2000) })), 1000)).toBeNull();
    expect(await readJson(req({ "content-type": "application/json" }, "{bad"))).toBeNull();
  });
});

describe("providers", () => {
  it("creditsOf accepts numbers and numeric strings only", () => {
    expect(creditsOf(2)).toBe(2);
    expect(creditsOf("1.5")).toBe(1.5);
    expect(creditsOf(null)).toBeNull();
    expect(creditsOf("")).toBeNull();
    expect(creditsOf(-1)).toBeNull();
    expect(creditsOf("2 credits")).toBeNull();
  });

  it("higgsfield takes only listed image models", () => {
    expect(HIGGSFIELD_IMAGE_MODELS.has("nano_banana_2")).toBe(true);
    expect(HIGGSFIELD_IMAGE_MODELS.has("seedance_2")).toBe(false);
  });

  it("kiePollMs never spins", () => {
    expect(kiePollMs(undefined)).toBe(3000);
    expect(kiePollMs("")).toBe(3000);
    expect(kiePollMs("0")).toBe(3000);
    expect(kiePollMs("-5")).toBe(3000);
    expect(kiePollMs("500")).toBe(500);
  });

  it("inspectImage accepts a WebP whose odd payload carries a pad byte", () => {
    // RIFF size 23 (odd) + 1 pad byte: 8 + 23 + 1 = 32 bytes. VP8X canvas 64 x 32.
    const b = Buffer.alloc(32);
    b.write("RIFF", 0, "ascii");
    b.writeUInt32LE(23, 4);
    b.write("WEBPVP8X", 8, "ascii");
    b.writeUIntLE(63, 24, 3);
    b.writeUIntLE(31, 27, 3);
    expect(inspectImage(new Uint8Array(b))).toEqual({ mime: "image/webp", width: 64, height: 32 });
    b.writeUInt32LE(22, 4);
    expect(inspectImage(new Uint8Array(b))).toBeNull();
  });

  it("abortError keeps the reason the deadline set", () => {
    const c = new AbortController();
    c.abort(new ProviderError("provider_timeout", "deadline"));
    expect(abortError(c.signal).code).toBe("provider_timeout");
    const plain = new AbortController();
    plain.abort();
    expect(abortError(plain.signal).code).toBe("canceled");
  });
});

describe("agent remix sources", () => {
  it("allows only the run's allowed set, after one refresh", async () => {
    let refreshed = 0;
    const run = { sourceItemIds: new Set(["u_" + "a".repeat(32)]), refreshSources: async () => void refreshed++ } as LiveRun;
    await expect(checkRunSources(run, [{ itemId: "u_" + "a".repeat(32) }])).resolves.toBeUndefined();
    expect(refreshed).toBe(0);
    await expect(checkRunSources(run, [{ itemId: "lib-private" }])).rejects.toThrow(/selected/);
    expect(refreshed).toBe(1);
  });
});

describe("generation concurrency", () => {
  it("refuses a new job while the machine-wide cap is running, before any estimate or spend", async () => {
    const g = agentGlobals();
    g.recovered = true; // no store recovery pass in this unit check
    const held: string[] = [];
    for (let i = 0; i < MAX_OPEN_JOBS; i++) {
      const id = `g_cap_${i}`;
      g.jobs.set(id, new Promise<void>(() => {}));
      held.push(id);
    }
    try {
      const err = await startJob(fixtureScope(), { mode: "generate", prompt: "x", sources: [], maxCredits: 1 } as never, { requestedBy: "user" } as never).catch((e) => e);
      expect(err.status).toBe(429);
      expect(g.starting).toBe(0);
    } finally {
      for (const id of held) g.jobs.delete(id);
    }
  });
});

describe("chat route intake", () => {
  const body = JSON.stringify({ scope: { type: "library" }, message: "hi", context: { surface: "library", selectedNodeIds: [], itemIds: [] } });
  it("refuses a non-JSON body with 415 and a gone client with 499, before any run starts", async () => {
    const { POST } = await import("@/app/api/agent/chat/route");
    const text = await POST(new Request("http://127.0.0.1:5330/api/agent/chat", { method: "POST", headers: { "content-type": "text/plain" }, body }));
    expect(text.status).toBe(415);
    const gone = new AbortController();
    gone.abort();
    const res = await POST(
      new Request("http://127.0.0.1:5330/api/agent/chat", { method: "POST", headers: { "content-type": "application/json" }, body, signal: gone.signal }),
    );
    expect(res.status).toBe(499);
    expect(JSON.parse((await res.text()).trim())).toMatchObject({ type: "error", code: "stopped" });
  });
});

describe("route helpers (audit #41, #42)", () => {
  it("firstParams keeps the first value of a repeated key", () => {
    expect(firstParams(new URLSearchParams("q=red&q=blue&sort=new"))).toEqual({ q: "red", sort: "new" });
  });

  it("guarded turns a throw into JSON 500 without the internal message", async () => {
    const err = console.error;
    console.error = () => {};
    try {
      const res = await guarded(async () => {
        throw new Error("secret detail");
      })();
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "internal error" });
      expect(await guarded(() => new Response("ok"))().then((r) => r.text())).toBe("ok");
    } finally {
      console.error = err;
    }
  });
});
