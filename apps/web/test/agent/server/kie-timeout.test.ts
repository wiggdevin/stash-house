// @vitest-environment node
/**
 * Audit 2026-12-15 wave 3: Kie's own 5-minute timeout. A stall before createTask is sent (an upload with no headers or a
 * stalled upload body) is a provider_timeout marked beforeSubmit, so the job's reservation goes back. A stalled body read
 * (createTask or recordInfo) is a provider_timeout, not "response too large". No network: fetch is stubbed and
 * AbortSignal.timeout hands back a signal the test fires. No library, no key (a dummy one).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const kie = await import("@/agent-server/providers/kie");
const { ProviderError } = await import("@/agent-server/providers/types");

const dir = mkdtempSync(join(tmpdir(), "kie-timeout-"));
const src = join(dir, "src.png");
writeFileSync(src, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let fire: () => void = () => undefined;
beforeEach(() => {
  process.env.KIE_API_KEY = "test-key-not-real";
  process.env.STASH_KIE_POLL_MS = "100";
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const c = new AbortController();
    fire = () => c.abort(new DOMException("The operation timed out.", "TimeoutError"));
    return c.signal;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.KIE_API_KEY;
  delete process.env.STASH_KIE_POLL_MS;
});

/** A fetch that waits for the signal: no headers until the timeout fires. */
const noHeaders = (_u: unknown, init?: RequestInit) =>
  new Promise<Response>((_r, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
/** A 200 whose body never ends until the signal fires (the stream errors with the abort, as undici does). */
const stalledBody = (_u: unknown, init?: RequestInit) =>
  Promise.resolve(
    new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode("{"));
          init?.signal?.addEventListener("abort", () => c.error(init.signal!.reason));
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
const remix = { model: kie.KIE_REMIX_MODEL, resolution: null, quality: null, aspect: "1:1", sourceCount: 1 };
const generate = { model: kie.KIE_GENERATE_MODEL, resolution: null, quality: null, aspect: "1:1", sourceCount: 0 };

/** Run `p`, firing Kie's timeout once `fetch` has been called `calls` times. */
async function timedOut<T>(p: () => Promise<T>, fetchStub: ReturnType<typeof vi.fn>, calls: number) {
  vi.stubGlobal("fetch", fetchStub);
  const run = p().then(
    () => null,
    (e: unknown) => e,
  );
  while (fetchStub.mock.calls.length < calls) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  fire();
  return (await run) as InstanceType<typeof ProviderError> | null;
}

describe("Kie's own timeout", () => {
  it("an upload that sends no headers: provider_timeout, beforeSubmit (no createTask was sent)", async () => {
    const f = vi.fn(noHeaders);
    const e = await timedOut(() => kie.kieProvider.submit({ mode: "remix", prompt: "p", choice: remix, sourceFiles: [src], signal: new AbortController().signal }), f, 1);
    expect(e).toBeInstanceOf(ProviderError);
    expect({ code: e!.code, beforeSubmit: e!.beforeSubmit }).toEqual({ code: "provider_timeout", beforeSubmit: true });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("an upload whose body stalls: provider_timeout, beforeSubmit", async () => {
    const f = vi.fn(stalledBody);
    const e = await timedOut(() => kie.kieProvider.submit({ mode: "remix", prompt: "p", choice: remix, sourceFiles: [src], signal: new AbortController().signal }), f, 1);
    expect({ code: e!.code, beforeSubmit: e!.beforeSubmit }).toEqual({ code: "provider_timeout", beforeSubmit: true });
  });

  it("a createTask whose body stalls: provider_timeout, not beforeSubmit (the paid call went out)", async () => {
    const f = vi.fn(stalledBody);
    const e = await timedOut(() => kie.kieProvider.submit({ mode: "generate", prompt: "p", choice: generate, sourceFiles: [], signal: new AbortController().signal }), f, 1);
    expect({ code: e!.code, beforeSubmit: e!.beforeSubmit }).toEqual({ code: "provider_timeout", beforeSubmit: false });
  });

  it("a recordInfo poll whose body stalls: provider_timeout", async () => {
    const f = vi.fn(stalledBody);
    const e = await timedOut(() => kie.kieProvider.follow("task_1", { mode: "generate", prompt: "p", choice: generate, signal: new AbortController().signal }), f, 1);
    expect(e?.code).toBe("provider_timeout");
  });

  it("a user stop during a stalled upload is still canceled, and an oversized body is still provider_error", async () => {
    const user = new AbortController();
    const f = vi.fn(noHeaders);
    vi.stubGlobal("fetch", f);
    const run = kie.kieProvider.submit({ mode: "remix", prompt: "p", choice: remix, sourceFiles: [src], signal: user.signal }).then(() => null, (e: unknown) => e as InstanceType<typeof ProviderError>);
    while (!f.mock.calls.length) await new Promise((r) => setTimeout(r, 5));
    user.abort();
    expect((await run)?.code).toBe("canceled");
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response("x".repeat((1 << 20) + 1), { status: 200 }))));
    const big = await kie.kieProvider.submit({ mode: "generate", prompt: "p", choice: generate, sourceFiles: [], signal: new AbortController().signal }).then(() => null, (e: unknown) => e as InstanceType<typeof ProviderError>);
    expect({ code: big?.code, message: big?.message }).toEqual({ code: "provider_error", message: "Kie response too large" });
  });
});
