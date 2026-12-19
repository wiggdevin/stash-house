import { crc32, deflateSync } from "node:zlib";
import { GEN_SIDE_MAX, GenErrorCodeSchema } from "@stash/schema";
import { agentServerConfig } from "../config";
import { MOCK_TABLE, mockCredits } from "./options";
import { abortError, ProviderError, type DurableImageProvider } from "./types";

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function colourFor(prompt: string): [number, number, number] {
  let h = 2166136261;
  for (const c of prompt) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return [h & 0xff, (h >>> 8) & 0xff, (h >>> 16) & 0xff];
}

const side = (n: number | undefined, fallback: number) => Math.max(16, Math.min(GEN_SIDE_MAX, Math.round(n ?? fallback)));

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    const abort = () => { clearTimeout(t); reject(abortError(signal)); };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export const mockProvider = {
  name: "mock",
  table: MOCK_TABLE,
  acceptsReferences: () => true,
  estimate: async (input: Parameters<DurableImageProvider["estimate"]>[0]) => ({ credits: mockCredits(agentServerConfig().mockCredits, input.choice) }),
  async submit(input) {
    const delay = Math.max(0, Number(process.env.STASH_MOCK_GEN_DELAY_MS) || 0);
    const fail = GenErrorCodeSchema.safeParse(process.env.STASH_MOCK_GEN_FAIL);
    const only = process.env.STASH_MOCK_GEN_FAIL_MATCH;
    const code = fail.success && (!only || input.prompt.includes(only)) ? fail.data : "ok";
    return `mock:${crypto.randomUUID()}:${Date.now() + delay}:${mockCredits(agentServerConfig().mockCredits, input.choice)}:${code}`;
  },
  async follow(id, input) {
    const parts = id.split(":");
    const [prefix, , due, cost, code] = parts;
    const failure = GenErrorCodeSchema.safeParse(code);
    if (parts.length !== 5 || parts.some((p) => !p.trim()) || prefix !== "mock" || !Number.isFinite(Number(due)) || !Number.isFinite(Number(cost)) || Number(cost) < 0 || (code !== "ok" && !failure.success))
      throw new ProviderError("provider_error", "invalid mock receipt");
    await wait(Number(due) - Date.now(), input.signal);
    if (failure.success) throw new ProviderError(failure.data, "mock failure");
    const width = side(input.width, 512), height = side(input.height, input.mode === "remix" ? 640 : 512);
    return { bytes: solidPng(width, height, colourFor(input.prompt)), mime: "image/png", width, height, model: input.choice.model, credits: Number(cost) };
  },
  async run(input) { return this.follow(await this.submit(input), input); },
} satisfies DurableImageProvider;
