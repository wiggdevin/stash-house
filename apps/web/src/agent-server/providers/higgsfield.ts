import { execFile } from "node:child_process";
import { HIGGSFIELD_TABLE, modelArgs, type GenChoice } from "./options";
import { abortError, asProviderError, downloadProviderImage, httpsUrl, ProviderError, type ImageProvider } from "./types";

export const HIGGSFIELD_IMAGE_MODELS = new Set(HIGGSFIELD_TABLE.models.flatMap((m) => [m.id, ...(m.aliases ?? [])]));

export function higgsfieldCommand(call: "cost" | "create", prompt: string, choice: GenChoice, sourceFiles: readonly string[]): string[] {
  const model = modelArgs(HIGGSFIELD_TABLE, prompt, choice);
  if (!model) throw new ProviderError("provider_rejected", "not an allowed image model", true);
  return call === "cost"
    ? ["generate", "cost", ...model, "--json"]
    : ["generate", "create", ...model, ...sourceFiles.map((f) => `--image=${f}`), "--wait", "--wait-timeout", "5m", "--json"];
}

const COST_TIMEOUT_MS = 30_000;
const RUN_TIMEOUT_MS = 6 * 60_000;
const MAX_OUTPUT = 1 << 20;
const bin = () => process.env.STASH_HIGGSFIELD_BIN || "higgsfield";
const childEnv = () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }) as unknown as NodeJS.ProcessEnv;

export const higgsfieldResultUrl = (raw: unknown): URL | null => httpsUrl(raw, (h) => h.endsWith(".cloudfront.net"));

export function creditsOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function classify(text: string): ProviderError {
  if (/not (signed|logged) in|unauthori[sz]ed|log ?in|auth/i.test(text)) return new ProviderError("provider_auth", "higgsfield session missing");
  if (/insufficient|not enough credits|balance|top ?up|payment/i.test(text)) return new ProviderError("provider_credits", "higgsfield credits exhausted");
  if (/invalid|unknown (model|param|flag)|required|not allowed|moderation|nsfw|rejected/i.test(text)) return new ProviderError("provider_rejected", "higgsfield refused the request");
  return new ProviderError("provider_error", "higgsfield call failed");
}

function chargeIn(stdout: string): number | null {
  if (stdout.length > MAX_OUTPUT) return null;
  try {
    const out = JSON.parse(stdout);
    const job = (Array.isArray(out) ? out[0] : out) as { credits?: unknown } | undefined;
    return job && typeof job === "object" ? creditsOf(job.credits) : null;
  } catch { return null; }
}

function run(args: string[], timeoutMs: number, signal?: AbortSignal, create = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(/*turbopackIgnore: true*/ bin(), args, { env: childEnv(), timeout: timeoutMs, maxBuffer: MAX_OUTPUT, signal, killSignal: "SIGKILL", windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve(String(stdout));
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      if (signal?.aborted) return reject(abortError(signal));
      if (e.code === "ENOENT") return reject(new ProviderError("provider_auth", "higgsfield CLI not found", true));
      if (e.killed || e.signal === "SIGKILL") return reject(new ProviderError("provider_timeout", "higgsfield took too long"));
      const failed = classify(`${stdout}\n${stderr}`);
      const charged = create && typeof e.code === "number" ? chargeIn(String(stdout)) : null;
      reject(charged === null ? failed : new ProviderError(failed.code, failed.message, false, charged));
    });
  });
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new ProviderError("bad_result", "higgsfield printed no JSON"); }
}

export const higgsfieldProvider: ImageProvider = {
  name: "higgsfield",
  table: HIGGSFIELD_TABLE,
  acceptsReferences: () => true,
  async estimate(input) {
    const out = parseJson(await run(higgsfieldCommand("cost", input.prompt, input.choice, []), COST_TIMEOUT_MS)) as { credits?: unknown };
    const credits = creditsOf(out?.credits);
    if (credits === null) throw new ProviderError("bad_result", "higgsfield cost has no credits");
    return { credits };
  },
  async run(input) {
    const m = input.choice.model;
    let charged: number | null = null;
    try {
      const out = parseJson(await run(higgsfieldCommand("create", input.prompt, input.choice, input.sourceFiles), RUN_TIMEOUT_MS, input.signal, true));
      const job = (Array.isArray(out) ? out[0] : out) as { status?: unknown; result_url?: unknown; credits?: unknown } | undefined;
      if (!job || typeof job !== "object") throw new ProviderError("bad_result", "higgsfield printed no job");
      charged = creditsOf(job.credits);
      if (job.status !== "completed") throw new ProviderError(job.status === "nsfw" ? "provider_rejected" : "provider_error", "higgsfield job did not complete");
      const url = higgsfieldResultUrl(job.result_url);
      if (!url) throw new ProviderError("bad_result", "result URL is not https on CloudFront");
      const img = await downloadProviderImage(url, input.signal, "result download failed", "result is not a complete PNG, JPEG or WebP");
      return { ...img, model: m, credits: charged ?? NaN };
    } catch (e) { throw asProviderError(e, input.signal, charged); }
  },
};
