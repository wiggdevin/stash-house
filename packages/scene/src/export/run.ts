// Node only. Runs the fixed Blender script and usdchecker as child processes: absolute tool paths, a scrubbed
// environment, a private temp folder, a timeout, cancellation and bounded output. Each tool runs in a process group
// of its own; a timeout or cancel kills that whole group (the tool and anything it started), and so does the tool's
// exit, so nothing it started outlives it. Only that group id is ever signalled.
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export type ToolOptions = { blenderPath?: string; usdcheckerPath?: string };
export type Tools = { blender: string | null; usdchecker: string | null };

/** An absolute path to a regular file this process may run (a link to one is followed); anything else is no tool. */
const usable = (p: string | undefined): string | null => {
  if (!p || !isAbsolute(p)) return null;
  try { if (!statSync(p).isFile()) return null; accessSync(p, constants.X_OK); return p; } catch { return null; }
};

/** Tool paths come from options, then STASH_BLENDER_PATH / STASH_USDCHECKER_PATH. Nothing is guessed. */
export function resolveTools(opts: ToolOptions = {}, env: Readonly<Record<string, string | undefined>> = process.env): Tools {
  return { blender: usable(opts.blenderPath ?? env.STASH_BLENDER_PATH), usdchecker: usable(opts.usdcheckerPath ?? env.STASH_USDCHECKER_PATH) };
}

export type RunResult = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; timedOut: boolean; cancelled: boolean; ms: number };

const TAIL = 64 * 1024;
const keepTail = (s: string): string => (s.length > TAIL ? s.slice(-TAIL) : s);

/** The empty, read-only folder inside the job folder that Blender's user folders point at (made by the job). */
export const USER_DIR = "blender-user";

/**
 * The only environment a tool sees: no user variables, no credentials, home and temp inside the job folder, Blender's
 * user folders an empty folder it cannot write (no add-ons, startup scripts or preferences), and Python that does not
 * put the script's folder on its import path.
 */
export function scrubbedEnv(workDir: string): NodeJS.ProcessEnv {
  const user = join(workDir, USER_DIR);
  return {
    HOME: workDir, TMPDIR: workDir, LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin",
    BLENDER_USER_RESOURCES: user, BLENDER_USER_CONFIG: user, BLENDER_USER_SCRIPTS: user, BLENDER_USER_EXTENSIONS: user,
    PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONSAFEPATH: "1",
  } as NodeJS.ProcessEnv;
}

/** A job output that cannot be read safely: not a plain file, or larger than its limit. The message is a phrase. */
export class JobFileError extends Error {}

/**
 * Read one file a tool wrote into the job folder: only a regular file (a link, folder or pipe is refused without being
 * followed or waited on), its size taken from the open handle and checked against `maxBytes` before anything is read,
 * read once into one buffer. `what` names it in the refusal ("the package").
 */
export async function readJobFile(path: string, maxBytes: number, what: string): Promise<Uint8Array> {
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new JobFileError(`${what} was not written`);
    throw new JobFileError(`${what} is not a plain file`);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new JobFileError(`${what} is not a plain file`);
    if (st.size > maxBytes) throw new JobFileError(`${what} is larger than ${maxBytes} bytes`);
    const out = new Uint8Array(st.size);
    let off = 0;
    while (off < out.length) {
      const { bytesRead } = await fh.read(out, off, out.length - off, off);
      if (!bytesRead) break;
      off += bytesRead;
    }
    if (off !== out.length) throw new JobFileError(`${what} changed while it was read`);
    return out;
  } finally {
    await fh.close();
  }
}

export function runProcess(bin: string, args: readonly string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }): Promise<RunResult> {
  if (!isAbsolute(bin)) return Promise.reject(new Error("tool path must be absolute"));
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return resolve({ code: null, signal: null, stdout: "", stderr: "", timedOut: false, cancelled: true, ms: 0 });
    const start = Date.now();
    let stdout = "", stderr = "", timedOut = false, cancelled = false;
    const child = spawn(bin, [...args], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: true });
    const pid = child.pid;
    const killGroup = () => {
      if (pid === undefined) return;
      try { process.kill(-pid, "SIGKILL"); } catch { /* the group is already gone */ }
    };
    const kill = () => { killGroup(); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
    // Anything the tool left running dies with it; its output pipes then close.
    child.on("exit", killGroup);
    const timer = setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs);
    const onAbort = () => { cancelled = true; kill(); };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout = keepTail(stdout + c); });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr = keepTail(stderr + c); });
    child.on("error", (e) => { clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort); reject(e); });
    child.on("close", (code, signal) => {
      killGroup();
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, signal, stdout, stderr, timedOut, cancelled, ms: Date.now() - start });
    });
  });
}

export const blenderArgs = (script: string, ...rest: string[]): string[] =>
  ["-b", "--factory-startup", "-noaudio", "--disable-autoexec", "--offline-mode", "--python-exit-code", "1", "--python", script, "--", ...rest];

/** Longest script error line shown in a message, after the job folder path is hidden. */
export const ERROR_LINE_CHARS = 300;
/** A script's own error line (after `prefix`), with the job folder hidden and its length capped. */
export const errorLine = (line: string, prefix: string, workDir: string): string => line.slice(prefix.length).split(workDir).join("<job>").slice(0, ERROR_LINE_CHARS);

/** The last few meaningful lines of a tool's output, with the job folder path removed. */
export function lastLines(s: string, workDir: string, n = 4): string {
  return s.split(/\r?\n/).map((l) => l.split(workDir).join("<job>").trim()).filter(Boolean).slice(-n).join(" | ").slice(0, 800);
}
