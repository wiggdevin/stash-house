/**
 * Higgsfield provider (owner: Agent-A), the default. Uses the `higgsfield` CLI, which already holds Devin's session.
 * One argument builder (higgsfieldArgs) makes the model and option flags for both calls from the normalized choice,
 * so the two differ only in media files and wait/output flags (amendment G-A1):
 *   estimate: `higgsfield generate cost <model> --prompt=<p> --aspect_ratio=<r> [--resolution=] [--quality=] [pinned] --json`
 *             -> {"credits": n} (no --image here: the CLI uploads local files, and an estimate must send nothing)
 *   run:      `higgsfield generate create <same flags> [--image=<file>]... --wait --wait-timeout 5m --json`,
 *             then download the result_url it prints (https on a CloudFront host only, capped size).
 * Spawned with execFile (no shell), a PATH/HOME-only environment, a timeout and the job's AbortSignal. CLI output is
 * never logged, stored or returned: failures map to fixed codes. STASH_HIGGSFIELD_BIN overrides the binary (tests).
 */
import { execFile } from "node:child_process";
import type { GenChoice } from "./options";
import { findModel, HIGGSFIELD_TABLE } from "./options";
import { ProviderError, RESULT_MAX_BYTES, abortError, asProviderError, inspectImage, readBodyCapped, type ImageProvider } from "./types";

/** Every id the server accepts (table ids and aliases). Anything else is refused before a call. */
export const HIGGSFIELD_IMAGE_MODELS = new Set(HIGGSFIELD_TABLE.models.flatMap((m) => [m.id, ...(m.aliases ?? [])]));

/**
 * The model and option arguments for one normalized choice, shared by `generate cost` and `generate create`. Only
 * flags the model has: resolution and quality where the table offers them, and its pinned flags (batch 1, PNG).
 */
export function higgsfieldArgs(prompt: string, choice: GenChoice): string[] {
  const entry = findModel(HIGGSFIELD_TABLE, choice.model);
  if (!entry || entry.id !== choice.model) throw new ProviderError("provider_rejected", "not an allowed image model", true);
  const args = [entry.id, `--prompt=${prompt}`, `--aspect_ratio=${choice.aspect}`];
  if (entry.resolution && choice.resolution) args.push(`--resolution=${choice.resolution}`);
  if (entry.quality && choice.quality) args.push(`--quality=${choice.quality}`);
  for (const [k, v] of Object.entries(entry.fixed)) args.push(`--${k}=${v}`);
  return args;
}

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

/** Classify CLI failure text into our codes. The text itself never leaves this function. */
function classify(text: string): ProviderError {
  if (/not (signed|logged) in|unauthori[sz]ed|log ?in|auth/i.test(text)) return new ProviderError("provider_auth", "higgsfield session missing");
  if (/insufficient|not enough credits|balance|top ?up|payment/i.test(text)) return new ProviderError("provider_credits", "higgsfield credits exhausted");
  if (/invalid|unknown (model|param|flag)|required|not allowed|moderation|nsfw|rejected/i.test(text)) return new ProviderError("provider_rejected", "higgsfield refused the request");
  return new ProviderError("provider_error", "higgsfield call failed");
}

/**
 * The charge a `generate create` job reports, read from its JSON (an array of jobs or one job); null when the output is
 * not that JSON, is over the output cap, or carries no valid credit count.
 */
function chargeIn(stdout: string): number | null {
  if (stdout.length > MAX_OUTPUT) return null;
  let out: unknown;
  try {
    out = JSON.parse(stdout);
  } catch {
    return null;
  }
  const job = (Array.isArray(out) ? out[0] : out) as { credits?: unknown } | undefined;
  return job && typeof job === "object" ? creditsOf(job.credits) : null;
}

/**
 * Runs the CLI. With `create`, a nonzero exit that still printed a bounded, valid job JSON keeps the charge it reports
 * (Sol review BLOCK 4); an unknown charge stays null, so the job keeps its reservation.
 */
function run(args: string[], timeoutMs: number, signal?: AbortSignal, create = false): Promise<string> {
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
        const failed = classify(`${stdout}\n${stderr}`);
        const charged = create && typeof e.code === "number" ? chargeIn(String(stdout)) : null;
        reject(charged === null ? failed : new ProviderError(failed.code, failed.message, false, charged));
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
  table: HIGGSFIELD_TABLE,
  // --image=<file> is passed in either mode (run below), up to the model's maxSources (the normalizer checks it).
  acceptsReferences: () => true,
  async estimate(input) {
    const out = parseJson(await run(["generate", "cost", ...higgsfieldArgs(input.prompt, input.choice), "--json"], COST_TIMEOUT_MS)) as { credits?: unknown };
    const credits = creditsOf(out?.credits);
    if (credits === null) throw new ProviderError("bad_result", "higgsfield cost has no credits");
    return { credits };
  },
  async run(input) {
    const m = input.choice.model;
    // Read from the CLI's answer before the download and the image check: a charged result that fails them still counts.
    let charged: number | null = null;
    try {
      const args = ["generate", "create", ...higgsfieldArgs(input.prompt, input.choice)];
      for (const f of input.sourceFiles) args.push(`--image=${f}`);
      args.push("--wait", "--wait-timeout", "5m", "--json");
      const out = parseJson(await run(args, RUN_TIMEOUT_MS, input.signal, true));
      const job = (Array.isArray(out) ? out[0] : out) as { status?: unknown; result_url?: unknown; credits?: unknown } | undefined;
      if (!job || typeof job !== "object") throw new ProviderError("bad_result", "higgsfield printed no job");
      charged = creditsOf(job.credits);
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
      return { bytes, ...img, model: m, credits: charged ?? NaN };
    } catch (e) {
      throw asProviderError(e, input.signal, charged);
    }
  },
};
