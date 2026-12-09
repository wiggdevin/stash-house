/**
 * Runs ffmpeg or ffprobe: execFile with an absolute binary and a fixed argv (no shell), a hard timeout, an abort
 * signal and a capped buffer. `-progress pipe:1` lines are parsed into 0..1.
 */
import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";

export interface RunOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called with each stdout chunk as it arrives. */
  onStdout?: (chunk: string) => void;
  maxBuffer?: number;
}

export class ToolRunError extends Error {
  constructor(
    message: string,
    readonly reason: "timeout" | "aborted" | "failed",
    readonly stderr: string,
  ) {
    super(message);
  }
}

export function runTool(bin: string, args: readonly string[], opts: RunOptions): Promise<{ stdout: string; stderr: string }> {
  if (!isAbsolute(bin)) return Promise.reject(new ToolRunError("tool path must be absolute", "failed", ""));
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      [...args],
      { timeout: opts.timeoutMs, killSignal: "SIGKILL", signal: opts.signal, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, windowsHide: true, env: { LANG: "C" } as unknown as NodeJS.ProcessEnv },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr });
        const tail = lastLines(String(stderr ?? ""));
        if (opts.signal?.aborted) return reject(new ToolRunError("render cancelled", "aborted", tail));
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
        if (e.killed && e.signal === "SIGKILL") return reject(new ToolRunError("render timed out", "timeout", tail));
        reject(new ToolRunError(tail || e.message, "failed", tail));
      },
    );
    if (opts.onStdout) child.stdout?.on("data", (c: Buffer | string) => opts.onStdout!(String(c)));
  });
}

/** The last few non-empty stderr lines, trimmed, for an error message. Paths stay out of user-facing text upstream. */
export function lastLines(s: string, n = 3): string {
  return s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n).join(" | ").slice(0, 500);
}

/**
 * Feed `-progress` output; returns the newest 0..1 fraction or null. Handles chunk boundaries: keep the returned
 * `rest` and pass it back in front of the next chunk.
 */
export function parseProgress(buffer: string, totalS: number): { progress: number | null; rest: string } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  let progress: number | null = null;
  for (const raw of lines) {
    const [key, value] = raw.trim().split("=", 2);
    if (key === "progress" && value === "end") progress = 1;
    else if ((key === "out_time_us" || key === "out_time_ms") && value && /^\d+$/.test(value)) {
      // ffmpeg reports out_time_ms in microseconds too (a long-standing naming bug).
      const s = Number(value) / 1_000_000;
      if (totalS > 0) progress = Math.max(0, Math.min(1, s / totalS));
    }
  }
  return { progress, rest };
}
