import { execFile } from "node:child_process";
import { HIGGSFIELD_TABLE, modelArgs, type GenChoice } from "./options";
import { abortError, asProviderError, downloadProviderImage, httpsUrl, ProviderError, type ImageProvider } from "./types";

export const HIGGSFIELD_IMAGE_MODELS = new Set(HIGGSFIELD_TABLE.models.flatMap((m) => [m.id, ...(m.aliases ?? [])]));
const COST_TIMEOUT_MS = 30_000, RUN_TIMEOUT_MS = 6 * 60_000, MAX_OUTPUT = 1 << 20;

export function higgsfieldCommand(call: "cost" | "create", prompt: string, choice: GenChoice, sourceFiles: readonly string[]): string[] {
  const model = modelArgs(HIGGSFIELD_TABLE, prompt, choice);
  if (!model) throw new ProviderError("provider_rejected", "not an allowed image model", true);
  return call === "cost" ? ["generate", "cost", ...model, "--json"] : ["generate", "create", ...model, ...sourceFiles.map((f) => `--image=${f}`), "--wait", "--wait-timeout", "5m", "--json"];
}

export function creditsOf(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const classify = (text: string) =>
  /not (signed|logged) in|unauthori[sz]ed|log ?in|auth/i.test(text) ? new ProviderError("provider_auth", "higgsfield session missing")
    : /insufficient|not enough credits|balance|top ?up|payment/i.test(text) ? new ProviderError("provider_credits", "higgsfield credits exhausted")
    : /invalid|unknown (model|param|flag)|required|not allowed|moderation|nsfw|rejected/i.test(text) ? new ProviderError("provider_rejected", "higgsfield refused the request")
    : new ProviderError("provider_error", "higgsfield call failed");

function run(args: string[], timeoutMs: number, signal?: AbortSignal, create = false): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" } as unknown as NodeJS.ProcessEnv;
    execFile(/*turbopackIgnore: true*/ process.env.STASH_HIGGSFIELD_BIN || "higgsfield", args, { env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT, signal, killSignal: "SIGKILL", windowsHide: true }, (err, stdout, stderr) => {
      const out = String(stdout);
      if (!err) { try { return resolve(JSON.parse(out)); } catch { return reject(new ProviderError("bad_result", "higgsfield printed no JSON")); } }
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
      if (signal?.aborted) return reject(abortError(signal));
      if (e.code === "ENOENT") return reject(new ProviderError("provider_auth", "higgsfield CLI not found", true));
      if (e.killed || e.signal === "SIGKILL") return reject(new ProviderError("provider_timeout", "higgsfield took too long"));
      const failed = classify(`${out}\n${stderr}`);
      let charged: number | null = null;
      if (create && typeof e.code === "number" && out.length <= MAX_OUTPUT) {
        try { const j = JSON.parse(out), row = Array.isArray(j) ? j[0] : j; if (row && typeof row === "object") charged = creditsOf(row.credits); } catch {}
      }
      reject(charged === null ? failed : new ProviderError(failed.code, failed.message, false, charged));
    });
  });
}

export const higgsfieldProvider: ImageProvider = {
  name: "higgsfield", table: HIGGSFIELD_TABLE, acceptsReferences: () => true,
  async estimate(input) {
    const credits = creditsOf(((await run(higgsfieldCommand("cost", input.prompt, input.choice, []), COST_TIMEOUT_MS)) as { credits?: unknown })?.credits);
    if (credits === null) throw new ProviderError("bad_result", "higgsfield cost has no credits");
    return { credits };
  },
  async run(input) {
    let charged: number | null = null;
    try {
      const out = await run(higgsfieldCommand("create", input.prompt, input.choice, input.sourceFiles), RUN_TIMEOUT_MS, input.signal, true);
      const job = (Array.isArray(out) ? out[0] : out) as { status?: unknown; result_url?: unknown; credits?: unknown } | undefined;
      if (!job || typeof job !== "object") throw new ProviderError("bad_result", "higgsfield printed no job");
      charged = creditsOf(job.credits);
      if (job.status !== "completed") throw new ProviderError(job.status === "nsfw" ? "provider_rejected" : "provider_error", "higgsfield job did not complete");
      const url = httpsUrl(job.result_url, (h) => h.endsWith(".cloudfront.net"));
      if (!url) throw new ProviderError("bad_result", "result URL is not https on CloudFront");
      return { ...(await downloadProviderImage(url, input.signal, "result download failed", "result is not a complete PNG, JPEG or WebP")), model: input.choice.model, credits: charged ?? NaN };
    } catch (e) { throw asProviderError(e, input.signal, charged); }
  },
};
