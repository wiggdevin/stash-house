import { afterEach, expect, it, vi } from "vitest";
import { ndjsonStream, STREAM_QUIET_MS } from "../../src/lib/api-kit";

afterEach(() => vi.useRealTimers());
const request = () => new Request("http://localhost/api/agent/chat", { method: "POST" });

it("keeps a silent run's connection open without changing its lines", async () => {
  vi.useFakeTimers();
  let say!: (r: IteratorResult<unknown>) => void;
  const events = { next: () => new Promise<IteratorResult<unknown>>((ok) => { say = ok; }) } as AsyncIterator<unknown>;
  const text = ndjsonStream(request(), events, () => {}, { prime: true }).text();
  await vi.advanceTimersByTimeAsync(STREAM_QUIET_MS * 3 + 1);
  say({ done: false, value: { type: "text", text: "a b" } });
  await vi.advanceTimersByTimeAsync(1);
  say({ done: true, value: undefined });
  const got = await text;
  expect(got).toBe(`${" ".repeat(4)}{"type":"text","text":"a b"}\n`);
  expect(JSON.parse(got)).toEqual({ type: "text", text: "a b" });
  expect(vi.getTimerCount()).toBe(0);
});

it("stops when the reader leaves", async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  let say!: (r: IteratorResult<unknown>) => void;
  const res = ndjsonStream(request(), { next: () => new Promise((ok) => { say = ok; }) } as AsyncIterator<unknown>, () => { stop(); say({ done: true, value: undefined }); }, { prime: true });
  const reader = res.body!.getReader();
  await reader.read(); // the opening space, after which the run is asked for its first event
  await vi.advanceTimersByTimeAsync(1);
  await reader.cancel();
  await vi.advanceTimersByTimeAsync(STREAM_QUIET_MS * 2);
  expect(stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
