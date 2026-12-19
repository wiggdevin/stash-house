import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { catalog, type GenChoice, type ProviderTable } from "./options";
import { abortError, asProviderError, downloadProviderImage, httpsUrl, ProviderError, readBodyCapped, type DurableImageProvider } from "./types";

export const KIE_BASE = "https://api.kie.ai/api/v1", KIE_GENERATE_MODEL = "google/nano-banana", KIE_REMIX_MODEL = "google/nano-banana-edit", KIE_SOURCE_MAX_BYTES = 30 << 20;
const KIE_UPLOAD_URL = "https://kieai.redpandaai.co/api/file-stream-upload";
const KIE_CREDITS: Record<string, number> = { [KIE_GENERATE_MODEL]: 4, [KIE_REMIX_MODEL]: 4 };
const KIE_RESULT_HOSTS = new Set(["tempfile.aiquickdraw.com"]), KIE_UPLOAD_HOSTS = new Set(["tempfile.redpandaai.co"]);
const ASPECTS = ["1:1", "9:16", "16:9", "3:4", "4:3", "3:2", "2:3", "5:4", "4:5", "21:9"];
const MAX_JSON = 1 << 20, TIMEOUT_MS = 5 * 60_000;

export const KIE_TABLE: ProviderTable = {
  provider: "kie", livePrice: false, defaults: { generate: KIE_GENERATE_MODEL, remix: KIE_REMIX_MODEL },
  models: catalog([
    { id: KIE_GENERATE_MODEL, label: "Nano Banana (Kie)", kind: "image", modes: ["generate"], resolution: null, quality: null, maxSources: 0, aspects: ASPECTS, fixed: { output_format: "png" } },
    { id: KIE_REMIX_MODEL, label: "Nano Banana edit (Kie)", kind: "image", modes: ["remix"], resolution: null, quality: null, maxSources: 4, aspects: ASPECTS, fixed: { output_format: "png" }, sourceMaxBytes: KIE_SOURCE_MAX_BYTES },
  ]),
};

export const kieInput = (prompt: string, choice: GenChoice, imageUrls: string[] | null): Record<string, unknown> =>
  ({ prompt, aspect_ratio: choice.aspect, ...KIE_TABLE.models.find((m) => m.id === choice.model)?.fixed, ...(imageUrls ? { image_urls: imageUrls } : {}) });
export const kiePollMs = (raw = process.env.STASH_KIE_POLL_MS) => { const n = Number(raw); return raw && Number.isFinite(n) && n >= 100 ? n : 3000; };
const httpsOn = (hosts: Set<string>, raw: unknown) => httpsUrl(raw, (h) => hosts.has(h));
const key = () => process.env.KIE_API_KEY || (() => { throw new ProviderError("provider_auth", "KIE_API_KEY is not set"); })();
const modelFor = (mode: "generate" | "remix", m: string) => {
  if (mode === "remix" ? m !== KIE_REMIX_MODEL : m !== KIE_GENERATE_MODEL) throw new ProviderError("provider_rejected", "unsupported Kie model for this mode");
  return m;
};
const bodyCode = (n: unknown): ProviderError =>
  n === 401 || n === 403 ? new ProviderError("provider_auth", "Kie refused the key")
    : n === 402 ? new ProviderError("provider_credits", "Kie credits exhausted")
    : n === 400 || n === 422 || n === 455 ? new ProviderError("provider_rejected", "Kie refused the request")
    : new ProviderError("provider_error", "Kie call failed");

async function api(url: string, init: RequestInit, signal: AbortSignal): Promise<any> {
  const res = await fetch(url, { ...init, redirect: "error", signal });
  if (!res.ok) { void res.body?.cancel().catch(() => undefined); throw bodyCode(res.status); }
  const raw = await readBodyCapped(res, MAX_JSON).catch((e: unknown) => { if (signal.aborted) throw e; throw new ProviderError("provider_error", "Kie response too large"); });
  let body: any = null;
  try { body = JSON.parse(Buffer.from(raw).toString("utf8")); } catch {}
  if (!body || typeof body !== "object") throw new ProviderError("provider_error", "Kie sent a bad body");
  if (body.code !== 200) throw bodyCode(body.code);
  return body.data;
}

async function upload(file: string, auth: Record<string, string>, signal: AbortSignal): Promise<string> {
  if ((await stat(file)).size > KIE_SOURCE_MAX_BYTES) throw new ProviderError("provider_rejected", "source image is too large for Kie", true);
  const form = new FormData();
  form.append("file", new Blob([await readFile(file)]), basename(file));
  form.append("uploadPath", "stash-studio/remix");
  form.append("fileName", `${crypto.randomUUID()}-${basename(file)}`);
  const d = await api(KIE_UPLOAD_URL, { method: "POST", headers: auth, body: form }, signal);
  const url = httpsOn(KIE_UPLOAD_HOSTS, d?.downloadUrl);
  if (!url) throw new ProviderError("provider_error", "Kie upload gave no usable URL");
  return url.href;
}

function kieFailure(e: unknown, signal: AbortSignal, userSignal: AbortSignal, beforeSubmit = false): ProviderError {
  if (!(e instanceof ProviderError) && signal.aborted && !userSignal.aborted) return new ProviderError("provider_timeout", "Kie took too long", beforeSubmit);
  const err = asProviderError(e, userSignal);
  return beforeSubmit && !err.beforeSubmit ? new ProviderError(err.code, err.message, true) : err;
}

export const kieProvider = {
  name: "kie", table: KIE_TABLE, acceptsReferences: (mode) => mode === "remix",
  async estimate(input) { return { credits: KIE_CREDITS[modelFor(input.mode, input.choice.model)]! }; },
  async submit(input) {
    const model = modelFor(input.mode, input.choice.model), signal = AbortSignal.any([input.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    let submitted = false;
    try {
      const auth = { authorization: `Bearer ${key()}` };
      const urls = input.mode === "remix" ? await (async () => { const u: string[] = []; for (const f of input.sourceFiles) u.push(await upload(f, auth, signal)); return u; })() : null;
      submitted = true;
      const created = await api(`${KIE_BASE}/jobs/createTask`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ model, input: kieInput(input.prompt, input.choice, urls) }) }, signal);
      const taskId: unknown = created?.taskId;
      if (typeof taskId !== "string" || !/^[\w-]{1,128}$/.test(taskId)) throw new ProviderError("provider_error", "Kie gave no task id");
      return taskId;
    } catch (e) { throw kieFailure(e, signal, input.signal, !submitted); }
  },
  async follow(taskId: string, input) {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    try {
      const auth = { authorization: `Bearer ${key()}` };
      let found: URL | null = null;
      for (;;) {
        let d: any = null;
        try { d = await api(`${KIE_BASE}/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, { headers: auth }, signal); }
        catch (e) { if (signal.aborted || (e instanceof ProviderError && e.code !== "provider_error")) throw e; }
        if (d?.state === "success") {
          let result: any = null;
          try { result = typeof d.resultJson === "string" ? JSON.parse(d.resultJson) : d.resultJson; } catch {}
          found = httpsOn(KIE_RESULT_HOSTS, result?.resultUrls?.[0]);
          if (!found) throw new ProviderError("bad_result", "Kie result URL is not on a Kie file host");
          break;
        }
        if (d?.state === "fail") throw new ProviderError("provider_rejected", "Kie generation failed");
        await new Promise((r) => setTimeout(r, kiePollMs()));
        if (signal.aborted) throw input.signal.aborted ? abortError(input.signal) : new ProviderError("provider_timeout", "stopped");
      }
      return { ...(await downloadProviderImage(found, signal, "Kie result download failed", "Kie result is not a complete PNG, JPEG or WebP")), model: input.choice.model, credits: NaN };
    } catch (e) { throw kieFailure(e, signal, input.signal); }
  },
  async run(input) { return this.follow(await this.submit(input), input); },
} satisfies DurableImageProvider;
