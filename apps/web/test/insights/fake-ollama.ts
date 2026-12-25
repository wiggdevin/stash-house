// A stand-in for the local model server. Tests never contact a real Ollama: the worker and the semantic route take
// this transport instead. Captions are chosen from the picture's average colour (decoded with ffmpeg), and embeddings
// come from a fixed concept table, so "evening sky by the sea" and "sunset over calm ocean" share a concept and no word.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFfmpeg } from "@stash/maker/clip";

export type FakeCall = { path: string; body: Record<string, unknown> };
type Concept = { words: string[]; axis: number };
const CONCEPTS: Concept[] = [
  { axis: 0, words: ["sunset", "ocean", "dusk", "evening", "sky", "sea", "horizon", "water", "golden"] },
  { axis: 1, words: ["bicycle", "street", "city", "road", "wheel", "urban"] },
  { axis: 2, words: ["leaf", "leaves", "plant", "forest", "fern", "botanical", "green"] },
];
export const DIM = 16;

export function embedText(text: string): number[] {
  const v = new Array<number>(DIM).fill(0), words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  for (const w of words) for (const c of CONCEPTS) if (c.words.includes(w)) v[c.axis]! += 1;
  // A small shared component, so unrelated texts sit near 0.1-0.2 like the measured model, never exactly zero.
  v[DIM - 1] = 0.35;
  for (let i = 0; i < words.length; i++) v[3 + (words[i]!.charCodeAt(0) % (DIM - 4))]! += 0.05;
  return v;
}

export function averageColor(jpegBase64: string): [number, number, number] {
  // Read from a file: a synchronous call that feeds its child over a pipe can wait forever.
  const dir = mkdtempSync(join(tmpdir(), "fake-ollama-")), file = join(dir, "image.jpg"); let b: Buffer | null;
  try {
    writeFileSync(file, Buffer.from(jpegBase64, "base64"));
    b = spawnSync(resolveFfmpeg()!.ffmpeg, ["-nostdin", "-v", "error", "-f", "mjpeg", "-i", file, "-vf", "scale=1:1:flags=area,format=rgb24", "-f", "rawvideo", "pipe:1"], { timeout: 30_000, killSignal: "SIGKILL" }).stdout;
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (!b || b.length < 3) throw new Error("fake ollama could not decode the image");
  return [b[0]!, b[1]!, b[2]!];
}

export function captionFor([r, g, b]: [number, number, number]) {
  if (r > g && r > b) return { title: "Sunset over a calm ocean", caption: "A warm sunset glowing over a calm ocean at dusk.", tags: ["sunset", "ocean", "dusk"] };
  if (b > r && b > g) return { title: "Blue bicycle on a city street", caption: "A blue bicycle parked on a city street.", tags: ["bicycle", "street", "city"] };
  return { title: "Fern leaves in a forest", caption: "Close view of green fern leaves in a forest.", tags: ["fern", "leaves", "forest"] };
}

export function fakeOllama(opts: { down?: () => boolean } = {}) {
  const calls: FakeCall[] = [];
  const transport = async (req: { path: string; body: unknown; signal?: AbortSignal }): Promise<unknown> => {
    req.signal?.throwIfAborted();
    const body = req.body as Record<string, unknown>;
    calls.push({ path: req.path, body });
    if (opts.down?.()) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    if (req.path === "/api/chat") {
      const messages = body.messages as { images?: string[] }[];
      const image = messages.flatMap((m) => m.images ?? [])[0];
      if (!image) throw new Error("no image sent");
      return { message: { content: JSON.stringify(captionFor(averageColor(image))) } };
    }
    if (req.path === "/api/embed") return { embeddings: (Array.isArray(body.input) ? body.input : [body.input]).map((t) => embedText(String(t))) };
    throw new Error(`unexpected path ${req.path}`);
  };
  return { transport, calls };
}

/** A small synthetic picture: a two-tone gradient so k-means has more than one cluster. */
export function syntheticImage(hex: string, hex2 = hex, size = "96x64", format: "png" | "jpg" = "png"): Uint8Array {
  const out = spawnSync(resolveFfmpeg()!.ffmpeg, ["-v", "error", "-f", "lavfi", "-i", `gradients=s=${size}:c0=0x${hex}:c1=0x${hex2}:n=2:seed=1`, "-frames:v", "1", "-f", "image2pipe", "-c:v", format === "png" ? "png" : "mjpeg", "pipe:1"], { timeout: 30_000, killSignal: "SIGKILL" });
  if (out.status !== 0 || !out.stdout?.length) throw new Error(`ffmpeg could not make a test image: ${out.stderr}`);
  return new Uint8Array(out.stdout);
}
