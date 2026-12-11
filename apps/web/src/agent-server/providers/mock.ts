/**
 * Mock provider (owner: Agent-A). Spends nothing and makes no network call: returns a small solid-colour PNG built
 * with node:zlib. It offers a table like a real provider (options.ts MOCK_TABLE) and records the choice. It costs
 * STASH_MOCK_GEN_CREDITS (default 0: a free placeholder) times a step that rises with the level and the quality, so a
 * test or an isolated QA run can see the price change. Every automated test uses it.
 * Test and QA knobs (read per call): STASH_MOCK_GEN_DELAY_MS waits before answering (honours the job signal);
 * STASH_MOCK_GEN_FAIL=<GenErrorCode> fails with that code (e.g. provider_error) after the delay; with
 * STASH_MOCK_GEN_FAIL_MATCH=<text> set, only a prompt that contains that text fails (W1-B2: one shot of a set). It returns the size it is
 * asked for, up to GEN_SIDE_MAX.
 */
import { crc32, deflateSync } from "node:zlib";
import { GEN_SIDE_MAX, GenErrorCodeSchema } from "@stash/schema";
import { agentServerConfig } from "../config";
import { MOCK_TABLE, mockCredits } from "./options";
import { abortError, ProviderError, type ImageProvider } from "./types";

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

/** A complete RGB PNG of one colour. */
export function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type RGB
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A stable colour per prompt, so the same prompt gives the same square. */
function colourFor(prompt: string): [number, number, number] {
  let h = 2166136261;
  for (const c of prompt) h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  return [h & 0xff, (h >>> 8) & 0xff, (h >>> 16) & 0xff];
}

const side = (n: number | undefined, fallback: number) => Math.max(16, Math.min(GEN_SIDE_MAX, Math.round(n ?? fallback)));

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(done, ms);
    function done() {
      signal.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(t);
      reject(abortError(signal));
    }
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export const mockProvider: ImageProvider = {
  name: "mock",
  table: MOCK_TABLE,
  acceptsReferences: () => true,
  estimate: async (input) => ({ credits: mockCredits(agentServerConfig().mockCredits, input.choice) }),
  run: async (input) => {
    await wait(Number(process.env.STASH_MOCK_GEN_DELAY_MS) || 0, input.signal);
    const fail = GenErrorCodeSchema.safeParse(process.env.STASH_MOCK_GEN_FAIL);
    const only = process.env.STASH_MOCK_GEN_FAIL_MATCH;
    if (fail.success && (!only || input.prompt.includes(only))) throw new ProviderError(fail.data, "mock failure");
    // A remix keeps the aspect of a 4:5 card unless a size is asked for; a generate is square.
    const width = side(input.width, 512);
    const height = side(input.height, input.mode === "remix" ? 640 : 512);
    return { bytes: solidPng(width, height, colourFor(input.prompt)), mime: "image/png", width, height, model: input.choice.model, credits: mockCredits(agentServerConfig().mockCredits, input.choice) };
  },
};
