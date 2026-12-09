/**
 * Higgsfield provider (owner: Agent-A), the default. Uses the `higgsfield` CLI, which already holds Devin's session.
 *   estimate: `higgsfield generate cost <model> --prompt=<p> --aspect_ratio=<r> --json`  -> {"credits": n}
 *             (no --image here: the CLI uploads local files, and an estimate must send nothing)
 *   run:      `higgsfield generate create <model> --prompt=<p> --aspect_ratio=<r> [--image <file>]... --wait --json`,
 *             then download the result_url it prints (https on a CloudFront host only, capped size).
 * Spawned with execFile (no shell), a PATH/HOME-only environment, a timeout and the job's AbortSignal. CLI output is
 * never logged, stored or returned: failures map to fixed codes. STASH_HIGGSFIELD_BIN overrides the binary (tests).
 */
import { execFile } from "node:child_process";
import { ProviderError, RESULT_MAX_BYTES, abortError, asProviderError, inspectImage, nearestAspect, readBodyCapped, type ImageProvider } from "./types";

const DEFAULT_MODEL = "nano_banana_2";
const ASPECTS = ["1:1", "3:2", "2:3", "4:3", "3:4", "4:5", "5:4", "9:16", "16:9", "21:9"] as const;
/**
 * Image models the agent and the UI may ask for (CLI slugs). Anything else is refused before a call: a video or
 * high-cost model would be charged and then fail the image check.
 */
export const HIGGSFIELD_IMAGE_MODELS = new Set(["nano_banana_2", "nano_banana_2_lite", "nano_banana_pro", "gpt_image_2", "text2image_soul_v2"]);
const COST_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 6 * 60_000;
const MAX_OUTPUT = 1 << 20;

const bin = () => process.env.STASH_HIGGSFIELD_BIN || "higgsfield";
const childEnv = () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }) as unknown as NodeJS.ProcessEnv;

/** Result hosts: Higgsfield serves results from CloudFront (seen 2026-12-06 in `generate list --json`). */
export function higgsfieldResultUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !u.hostname.endsWith(".cloudfront.net")) return null;
  return u;
}

function model(m: string | undefined): string {
  const out = m ?? DEFAULT_MODEL;
  if (!HIGGSFIELD_IMAGE_MODELS.has(out)) throw new ProviderError("provider_rejected", "not an allowed image model", true);
  return out;
}

/** Classify CLI failure text into our codes. The text itself never leaves this function. */
function classify(text: string): ProviderError {
  if (/not (signed|logged) in|unauthori[sz]ed|log ?in|auth/i.test(text)) return new ProviderError("provider_auth", "higgsfield session missing");
  if (/insufficient|not enough credits|balance|top ?up|payment/i.test(text)) return new ProviderError("provider_credits", "higgsfield credits exhausted");
  if (/invalid|unknown (model|param|flag)|required|not allowed|moderation|nsfw|rejected/i.test(text)) return new ProviderError("provider_rejected", "higgsfield refused the request");
  return new ProviderError("provider_error", "higgsfield call failed");
}

function run(args: string[], timeoutMs: number, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      /*turbopackIgnore: true*/ bin(),
      args,
      { env: childEnv(), timeout: timeoutMs, maxBuffer: MAX_OUTPUT, signal, killSignal: "SIGKILL", windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout));
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        if (signal?.aborted) return reject(abortError(signal));
        if (e.code === "ENOENT") return reject(new ProviderError("provider_auth", "higgsfield CLI not found", true));
        if (e.killed || e.signal === "SIGKILL") return reject(new ProviderError("provider_timeout", "higgsfield took too long"));
        reject(classify(`${stdout}\n${stderr}`));
      },
    );
  });
}

/**
 * A credit count from CLI JSON: a finite number >= 0, or a numeric string. null, "", booleans and anything else are
 * null (Number(null) and Number("") are 0, which would price a call at nothing).
 */
export function creditsOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError("bad_result", "higgsfield printed no JSON");
  }
}

export const higgsfieldProvider: ImageProvider = {
  name: "higgsfield",
  defaultModel: () => DEFAULT_MODEL,
  // --image=<file> is passed in either mode (run below).
  acceptsReferences: () => true,
  async estimate(input) {
    const m = model(input.model);
    const out = parseJson(
      await run(["generate", "cost", m, `--prompt=${input.prompt}`, `--aspect_ratio=${nearestAspect(input.width, input.height, ASPECTS)}`, "--json"], COST_TIMEOUT_MS),
    ) as { credits?: unknown };
    const credits = creditsOf(out?.credits);
    if (credits === null) throw new ProviderError("bad_result", "higgsfield cost has no credits");
    return { model: m, credits };
  },
  async run(input) {
    const m = model(input.model);
    try {
      const args = ["generate", "create", m, `--prompt=${input.prompt}`, `--aspect_ratio=${nearestAspect(input.width, input.height, ASPECTS)}`];
      for (const f of input.sourceFiles) args.push(`--image=${f}`);
      args.push("--wait", "--wait-timeout", "5m", "--json");
      const out = parseJson(await run(args, RUN_TIMEOUT_MS, input.signal));
      const job = (Array.isArray(out) ? out[0] : out) as { status?: unknown; result_url?: unknown; credits?: unknown } | undefined;
      if (!job || typeof job !== "object") throw new ProviderError("bad_result", "higgsfield printed no job");
      if (job.status !== "completed") throw new ProviderError(job.status === "nsfw" ? "provider_rejected" : "provider_error", "higgsfield job did not complete");
      const url = higgsfieldResultUrl(job.result_url);
      if (!url) throw new ProviderError("bad_result", "result URL is not https on CloudFront");
      const res = await fetch(url, { redirect: "error", signal: input.signal });
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        throw new ProviderError("provider_error", "result download failed");
      }
      const bytes = await readBodyCapped(res, RESULT_MAX_BYTES);
      const img = inspectImage(bytes);
      if (!img) throw new ProviderError("bad_result", "result is not a complete PNG, JPEG or WebP");
      return { bytes, ...img, model: m, credits: creditsOf(job.credits) ?? NaN };
    } catch (e) {
      throw asProviderError(e, input.signal);
    }
  },
};
