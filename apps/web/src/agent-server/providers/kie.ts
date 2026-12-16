/**
 * Kie.ai provider (owner: Agent-A), the fallback when the Higgsfield session is gone. Port of
 * morphic-studio-clone server/src/providers/kie.ts (createTask + poll recordInfo). Key: KIE_API_KEY from the process
 * settings at call time only; never logged, never returned, never written to the repo. Kie text never leaves this
 * module: failures map to fixed codes.
 *
 * Models (docs.kie.ai, read 2026-12-07):
 *   generate: google/nano-banana       input {prompt, aspect_ratio, output_format}
 *   remix:    google/nano-banana-edit  input {prompt, image_urls[], aspect_ratio, output_format}
 *             Sources go up first through Kie's file stream upload (https://kieai.redpandaai.co/api/file-stream-upload,
 *             multipart file + uploadPath + fileName, Bearer key -> data.downloadUrl; Kie deletes them after 24 h).
 * Credits: Kie's docs list no per-model price; KIE_CREDITS below is an estimate to confirm on the first real run.
 */
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { catalog, type GenChoice, type ProviderTable } from "./options";
import { ProviderError, RESULT_MAX_BYTES, abortError, asProviderError, inspectImage, readBodyCapped, type DurableImageProvider } from "./types";

export const KIE_BASE = "https://api.kie.ai/api/v1";
export const KIE_UPLOAD_URL = "https://kieai.redpandaai.co/api/file-stream-upload";
export const KIE_GENERATE_MODEL = "google/nano-banana";
export const KIE_REMIX_MODEL = "google/nano-banana-edit";
/** Estimated Kie credits per image (unverified: Kie's docs give no price; confirm on the first real run). */
export const KIE_CREDITS: Record<string, number> = { [KIE_GENERATE_MODEL]: 4, [KIE_REMIX_MODEL]: 4 };
/** Hosts that serve Kie results (Morphic, seen live 2026-12-06). Not the upload host: any Kie user can put files there. */
export const KIE_RESULT_HOSTS = new Set(["tempfile.aiquickdraw.com"]);
const KIE_UPLOAD_HOSTS = new Set(["tempfile.redpandaai.co"]);
const ASPECTS = ["1:1", "9:16", "16:9", "3:4", "4:3", "3:2", "2:3", "5:4", "4:5", "21:9"];
/** Largest source file sent to Kie; read whole into memory, so it is capped. */
export const KIE_SOURCE_MAX_BYTES = 30 << 20;
/**
 * One model per mode and no level (amendment G-A5): a wrong model or any level is refused by the normalizer. The price
 * is a fixed number in code, not a live quote (livePrice false; the card says so). PNG output is a pinned flag.
 */
export const KIE_TABLE: ProviderTable = {
  provider: "kie",
  livePrice: false,
  defaults: { generate: KIE_GENERATE_MODEL, remix: KIE_REMIX_MODEL },
  models: catalog([
    { id: KIE_GENERATE_MODEL, label: "Nano Banana (Kie)", kind: "image", modes: ["generate"], resolution: null, quality: null, maxSources: 0, aspects: ASPECTS, fixed: { output_format: "png" } },
    { id: KIE_REMIX_MODEL, label: "Nano Banana edit (Kie)", kind: "image", modes: ["remix"], resolution: null, quality: null, maxSources: 4, aspects: ASPECTS, fixed: { output_format: "png" }, sourceMaxBytes: KIE_SOURCE_MAX_BYTES },
  ]),
};

/**
 * The createTask `input` for a checked choice (pure; pinned by test/agent/server/gen-catalog.test.ts): the prompt, the
 * aspect, the model's pinned fields, and the uploaded source URLs for a remix (null: none sent).
 */
export function kieInput(prompt: string, choice: GenChoice, imageUrls: string[] | null): Record<string, unknown> {
  const entry = KIE_TABLE.models.find((m) => m.id === choice.model);
  return { prompt, aspect_ratio: choice.aspect, ...entry?.fixed, ...(imageUrls ? { image_urls: imageUrls } : {}) };
}
const MAX_JSON = 1 << 20;
/** Poll interval; a missing, empty, zero or negative setting means the default (a negative one would spin). */
export function kiePollMs(raw = process.env.STASH_KIE_POLL_MS): number {
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 100 ? n : 3000;
}
const TIMEOUT_MS = 5 * 60_000;

function httpsOn(hosts: Set<string>, raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && hosts.has(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

function key(): string {
  const k = process.env.KIE_API_KEY;
  if (!k) throw new ProviderError("provider_auth", "KIE_API_KEY is not set");
  return k;
}

function modelFor(mode: "generate" | "remix", m: string): string {
  const ok = mode === "remix" ? m === KIE_REMIX_MODEL : m === KIE_GENERATE_MODEL;
  if (!ok) throw new ProviderError("provider_rejected", "unsupported Kie model for this mode");
  return m;
}

const bodyCode = (n: unknown): ProviderError =>
  n === 401 || n === 403
    ? new ProviderError("provider_auth", "Kie refused the key")
    : n === 402
      ? new ProviderError("provider_credits", "Kie credits exhausted")
      : n === 400 || n === 422 || n === 455
        ? new ProviderError("provider_rejected", "Kie refused the request")
        : new ProviderError("provider_error", "Kie call failed");

async function api(url: string, init: RequestInit, signal: AbortSignal): Promise<any> {
  const res = await fetch(url, { ...init, redirect: "error", signal });
  if (!res.ok) {
    void res.body?.cancel().catch(() => undefined);
    throw bodyCode(res.status);
  }
  const raw = await readBodyCapped(res, MAX_JSON).catch((e: unknown) => {
    // A cut read (Kie's timeout or a stop) is a timeout or a cancel for the caller to map, not an oversized body.
    if (signal.aborted) throw e;
    throw new ProviderError("provider_error", "Kie response too large");
  });
  let body: any = null;
  try {
    body = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    /* handled below */
  }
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

export const kieProvider = {
  name: "kie",
  table: KIE_TABLE,
  // The Kie text-to-image model takes no image input; only the remix model uploads sources.
  acceptsReferences: (mode) => mode === "remix",
  async estimate(input) {
    return { credits: KIE_CREDITS[modelFor(input.mode, input.choice.model)]! };
  },
  async submit(input) {
    const model = modelFor(input.mode, input.choice.model);
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    let submitted = false;
    try {
      const auth = { authorization: `Bearer ${key()}` };
      let urls: string[] | null = null;
      if (input.mode === "remix") {
        urls = [];
        for (const f of input.sourceFiles) urls.push(await upload(f, auth, signal));
      }
      // One createTask per call, never retried: each one is a paid generation.
      submitted = true;
      const created = await api(`${KIE_BASE}/jobs/createTask`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ model, input: kieInput(input.prompt, input.choice, urls) }),
      }, signal);
      const taskId: unknown = created?.taskId;
      if (typeof taskId !== "string" || !/^[\w-]{1,128}$/.test(taskId)) throw new ProviderError("provider_error", "Kie gave no task id");
      return taskId;
    } catch (e) {
      // Before createTask went out (an upload timed out) the job's credits may go back.
      if (!(e instanceof ProviderError) && signal.aborted && !input.signal.aborted) throw new ProviderError("provider_timeout", "Kie took too long", !submitted);
      const err = asProviderError(e, input.signal);
      throw !submitted && !err.beforeSubmit ? new ProviderError(err.code, err.message, true) : err;
    }
  },
  async follow(taskId: string, input) {
    const model = input.choice.model;
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    try {
      const auth = { authorization: `Bearer ${key()}` };
      let found: URL | null = null;
      for (;;) {
        let d: any = null;
        try {
          d = await api(`${KIE_BASE}/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`, { headers: auth }, signal);
        } catch (e) {
          if (signal.aborted) throw e;
          if (e instanceof ProviderError && e.code !== "provider_error") throw e;
        }
        if (d?.state === "success") {
          let result: any = null;
          try {
            result = typeof d.resultJson === "string" ? JSON.parse(d.resultJson) : d.resultJson;
          } catch {
            /* handled below */
          }
          found = httpsOn(KIE_RESULT_HOSTS, result?.resultUrls?.[0]);
          if (!found) throw new ProviderError("bad_result", "Kie result URL is not on a Kie file host");
          break;
        }
        if (d?.state === "fail") throw new ProviderError("provider_rejected", "Kie generation failed");
        await new Promise((r) => setTimeout(r, kiePollMs()));
        if (signal.aborted) throw input.signal.aborted ? abortError(input.signal) : new ProviderError("provider_timeout", "stopped");
      }
      const res = await fetch(found, { redirect: "error", signal });
      if (!res.ok) {
        void res.body?.cancel().catch(() => undefined);
        throw new ProviderError("provider_error", "Kie result download failed");
      }
      const bytes = await readBodyCapped(res, RESULT_MAX_BYTES);
      const img = inspectImage(bytes);
      if (!img) throw new ProviderError("bad_result", "Kie result is not a complete PNG, JPEG or WebP");
      // Kie reports no charge: NaN means "not reported", so the job keeps its reservation and stores no charge (WARN 3).
      return { bytes, ...img, model, credits: NaN };
    } catch (e) {
      if (!(e instanceof ProviderError) && signal.aborted && !input.signal.aborted) throw new ProviderError("provider_timeout", "Kie took too long");
      throw asProviderError(e, input.signal);
    }
  },
  async run(input) {
    return this.follow(await this.submit(input), input);
  },
} satisfies DurableImageProvider;
