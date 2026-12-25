// Package only the companion connector, never databases or credentials.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdirSync, copyFileSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
const dir = dirname(fileURLToPath(import.meta.url)), out = join(dir, "dist"), archive = join(out, "stash-house-companion.zip");
const esbuild = createRequire(createRequire(join(dir, "../../packages/agent/package.json")).resolve("tsx/package.json"))("esbuild");
mkdirSync(out, { recursive: true });
await esbuild.build({ entryPoints: [join(dir, "companion.ts")], outfile: join(out, "stash-house-companion.mjs"), bundle: true, format: "esm", platform: "node", target: "node24", logLevel: "warning" });
copyFileSync(join(dir, "mcp-bridge.mjs"), join(out, "mcp-bridge.mjs"));
writeFileSync(join(out, "README.txt"), "Stash House Companion\nRequires Node 24+ and Claude Code, Codex, Antigravity or Grok Build CLI installed and signed in locally.\nOpen a terminal in this folder and run: node stash-house-companion.mjs\nEnter your Stash House URL, your connection token from the app, and agent choice (claude, codex, agy, grok). Approve each request in your terminal. Ctrl-C disconnects.\nYour AI credentials stay on your computer. The connection token expires and can be revoked in Stash House.\n");
rmSync(archive, { force: true });
execFileSync("/usr/bin/zip", ["-j", archive, join(out, "stash-house-companion.mjs"), join(out, "mcp-bridge.mjs"), join(out, "README.txt")], { stdio: "ignore", timeout: 60_000, killSignal: "SIGKILL" });
console.log("Packaged companion at tools/agent-connect/dist/stash-house-companion.zip");
