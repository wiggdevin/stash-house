import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { apiPort, callApi, readTokenFile, TOKEN_SHAPE, type ApiReply } from "./library-mcp";

interface SetupIo { out(line: string): void; sleep(ms: number): Promise<void>; now(): number; env: NodeJS.ProcessEnv; beforeRename?: () => void; }
const defaultIo: SetupIo = { out: (line) => process.stdout.write(`${line}\n`), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now, env: process.env };
export const POLL_MS = 2_000;
const SELF = fileURLToPath(new URL("../bin/stash-library-mcp.mjs", import.meta.url));
export const libraryBin = (env: NodeJS.ProcessEnv) => (env.STASH_LIBRARY_BIN?.startsWith("/") ? env.STASH_LIBRARY_BIN : SELF);
export const tokenPath = (env: NodeJS.ProcessEnv, port: number) => join(env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : join(homedir(), ".config"), "stash-house", `assistant-${port}.token`);

function ensureTokenDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.()) throw new Error("the token folder is not a folder owned by you");
  chmodSync(dir, 0o700);
}

export function writeTokenFile(file: string, token: string, beforeRename?: () => void): void {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    fchmodSync(fd, 0o600); writeSync(fd, token); fsyncSync(fd); closeSync(fd); fd = undefined;
    beforeRename?.();
    renameSync(tmp, file);
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
    throw error;
  }
  const dfd = openSync(dirname(file), constants.O_RDONLY);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
}

const arg = (argv: string[], name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const errorOf = (r: ApiReply) => { const e = (r.body as { error?: unknown } | null)?.error; return typeof e === "string" ? e.slice(0, 300) : `status ${r.status}`; };

export async function setup(argv: string[], io: SetupIo = defaultIo): Promise<number> {
  const api = arg(argv, "--api") ?? io.env.STASH_LIBRARY_API, port = apiPort(api);
  if (port === null || !api) { io.out("Usage: stash-library-mcp setup --api http://127.0.0.1:<port>/api [--name <assistant name>]"); return 2; }
  const clientName = (arg(argv, "--name") ?? "Assistant").trim().slice(0, 60) || "Assistant";
  const file = tokenPath(io.env, port), old = existsSync(file) ? readTokenFile(file) : null;
  const verifier = randomBytes(32).toString("base64url"), challenge = createHash("sha256").update(verifier).digest("base64url");
  let started: ApiReply;
  try { started = await callApi(port, "POST", "/assistant/pair/start", null, { clientName, challenge }); }
  catch { io.out(`Stash is not answering on 127.0.0.1:${port}. Start it and run setup again.`); return 1; }
  if (started.status !== 201) { io.out(`Stash refused the request: ${errorOf(started)}`); return 1; }
  const pair = started.body as { pairId: string; userCode: string; approveUrl: string; expiresAt: string };
  io.out(`Open this page and approve the connection:\n  ${pair.approveUrl}`);
  io.out(`Check that the page shows the code ${pair.userCode}. Waiting up to 5 minutes…`);
  const until = Date.parse(pair.expiresAt) + 5_000;
  let token: string | null = null;
  while (token === null) {
    if (io.now() > until) { io.out("The request expired. Nothing changed."); return 1; }
    await io.sleep(POLL_MS);
    let polled: ApiReply;
    try { polled = await callApi(port, "POST", "/assistant/pair/poll", null, { pairId: pair.pairId, verifier }); } catch { continue; }
    if (polled.status === 202) continue;
    if (polled.status === 410) { io.out("The request was denied or has expired. Nothing changed."); return 1; }
    const got = (polled.body as { token?: unknown } | null)?.token;
    if (polled.status !== 200 || typeof got !== "string" || !TOKEN_SHAPE.test(got)) { io.out(`Stash refused the request: ${errorOf(polled)}`); return 1; }
    token = got;
  }
  try { ensureTokenDir(dirname(file)); writeTokenFile(file, token, io.beforeRename); } catch {
    await callApi(port, "POST", "/assistant/me/revoke", token).catch(() => null);
    io.out(`Could not save the connection to ${file}; it was revoked. The old file is unchanged.`);
    return 1;
  }
  io.out(`Saved the connection to ${file} (mode 600).`);
  if (old && old !== token) {
    const revoked = await callApi(port, "POST", "/assistant/me/revoke", old).catch(() => null);
    io.out(revoked?.status === 200 ? "Revoked the previous connection." : revoked?.status === 401 ? "The previous connection was already invalid." : "Could not revoke the previous connection; revoke it on /connect-assistant.");
  }
  const env = { STASH_LIBRARY_API: api, STASH_LIBRARY_TOKEN_FILE: file }, BIN = libraryBin(io.env), q = (s: string) => JSON.stringify(s);
  io.out(`\nClaude Code:\n  claude mcp add stash-library --env STASH_LIBRARY_API=${api} --env STASH_LIBRARY_TOKEN_FILE=${file} -- node ${BIN}`);
  io.out(`\nCodex (~/.codex/config.toml):\n  [mcp_servers.stash-library]\n  command = "node"\n  args = [${q(BIN)}]\n  [mcp_servers.stash-library.env]\n  STASH_LIBRARY_API = ${q(api)}\n  STASH_LIBRARY_TOKEN_FILE = ${q(file)}\n  [mcp_servers.stash-library.tools.save_image_url]\n  approval_mode = "approve"\n  [mcp_servers.stash-library.tools.delete_board]\n  approval_mode = "approve"`);
  io.out(`\nOther MCP clients (JSON):\n  ${JSON.stringify({ mcpServers: { "stash-library": { command: "node", args: [BIN], env } } })}`);
  return 0;
}
