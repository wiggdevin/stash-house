// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentServerConfig, paidRunAllowed } from "@/agent-server/config";
import { getProvider } from "@/agent-server/providers";
import { codexImageArgs, codexImageConfig, codexImageEvents, codexImagePrompt, codexProvider } from "@/agent-server/providers/codex";
import { agentGlobals } from "@/agent-server/state";
import { solidPng } from "@/agent-server/providers/mock";
import { ChoiceError, CODEX_TABLE, normalizeChoice, publicOptions } from "@/agent-server/providers/options";

const root = mkdtempSync(join(tmpdir(), "codex-images-test-")), home = join(root, "home"), temp = join(root, "tmp");
const bin = join(root, "fake-codex.mjs"), plan = join(root, "plan.json"), log = join(root, "log.jsonl"), png = join(root, "result.png"), auth = join(home, ".codex", "auth.json");
const THREAD = "0190aaaa-bbbb-4ccc-8ddd-eeeeffff0000", FILE = "exec-0190aaaa-bbbb-4ccc-8ddd-eeeeffff0001.png";

const tool = (type: string, name = "image_generation") => ({ type, item: { id: "i1", type: "tool_call", tool: name } });
const GOOD = [{ type: "thread.started", thread_id: THREAD }, { type: "turn.started" }, tool("item.started", "exec"), tool("item.started"), tool("item.completed"), tool("item.completed", "exec"), { type: "turn.completed", usage: {} }];
interface Plan { login?: string; loginCode?: number; events?: unknown[]; file?: string | null; exit?: number; hang?: boolean; stubborn?: boolean }
const fake = (p: Plan = {}) => writeFileSync(plan, JSON.stringify({ login: "Logged in using ChatGPT", loginCode: 0, events: GOOD, file: FILE, exit: 0, ...p }));
const calls = (): any[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync, copyFileSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2), p = JSON.parse(readFileSync(${JSON.stringify(plan)}, "utf8")), home = process.env.CODEX_HOME;
const note = (o) => appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, home, pid: process.pid, env: Object.keys(process.env), link: lstatSync(join(home, "auth.json")).isSymbolicLink(), config: readFileSync(join(home, "config.toml"), "utf8"), ...o }) + "\\n");
if (args[0] === "login") { note({}); console.error(p.login); process.exit(p.loginCode); }
if (p.stubborn) process.on("SIGTERM", () => {});
note({ stdin: readFileSync(0, "utf8"), images: args.flatMap((a, i) => (a === "-i" ? [readFileSync(args[i + 1]).length] : [])) });
if (p.hang) setInterval(() => {}, 1000);
else {
  const dir = join(home, "generated_images", ${JSON.stringify(THREAD)});
  if (p.file) { mkdirSync(dir, { recursive: true }); copyFileSync(${JSON.stringify(png)}, join(dir, p.file)); }
  for (const e of p.events) console.log(JSON.stringify(e));
  process.exitCode = p.exit;
}
`);
chmodSync(bin, 0o755);
mkdirSync(join(home, ".codex"), { recursive: true }); mkdirSync(temp);

beforeEach(() => {
  writeFileSync(auth, "{}"); writeFileSync(png, solidPng(96, 64, [1, 2, 3])); rmSync(log, { force: true }); fake();
  for (const [k, v] of Object.entries({ HOME: home, TMPDIR: temp, STASH_CODEX_BIN: bin, OPENAI_API_KEY: "test-not-a-key", CODEX_API_KEY: "test-not-a-key" })) vi.stubEnv(k, v);
});
afterEach(() => {
  vi.unstubAllEnvs();
  expect([...(agentGlobals().onExit ?? [])], "the run's exit hook is removed").toEqual([]);
  expect(readdirSync(temp), "the run's Codex home is removed").toEqual([]);
  if (existsSync(auth)) expect(readFileSync(auth, "utf8")).toBe("{}");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const input = (sourceFiles: string[] = [], signal = new AbortController().signal) => {
  const mode = sourceFiles.length ? "remix" as const : "generate" as const;
  return { mode, prompt: "a red chair", choice: normalizeChoice(CODEX_TABLE, mode, { aspect: "3:2", sourceCount: sourceFiles.length }), sourceFiles, signal };
};

describe("settings", () => {
  it("is chosen only by name, and needs no paid-run switch", () => {
    expect(agentServerConfig({}).provider).toBe("higgsfield");
    const c = agentServerConfig({ STASH_GEN_PROVIDER: "codex" });
    expect([c.provider, c.paidRunOptIn, paidRunAllowed(c), getProvider("codex")]).toEqual(["codex", false, true, codexProvider]);
    expect(paidRunAllowed({ provider: "higgsfield", paidRunOptIn: false })).toBe(false);
    expect(paidRunAllowed({ provider: "kie", paidRunOptIn: false })).toBe(false);
  });

  it("offers one model for both modes, without levels, with up to four sources and no credits", async () => {
    const o = publicOptions(CODEX_TABLE, true);
    expect(o.models).toHaveLength(1);
    expect(o.models[0]).toMatchObject({ label: "Codex Images", modes: ["generate", "remix"], resolution: null, quality: null, maxSources: 4, settings: [] });
    expect(normalizeChoice(CODEX_TABLE, "generate", { sourceCount: 4 }).sourceCount).toBe(4);
    expect(() => normalizeChoice(CODEX_TABLE, "remix", { sourceCount: 5 })).toThrow(ChoiceError);
    expect(() => normalizeChoice(CODEX_TABLE, "generate", { sourceCount: 0, resolution: "2k" })).toThrow(ChoiceError);
    expect(await codexProvider.estimate(input())).toEqual({ credits: 0 });
  });

  it("turns every listed feature off except image generation and its host", () => {
    const features = codexImageConfig().split("[features]\n")[1]!.split("\n\n")[0]!.split("\n");
    expect(features.filter((l) => l.endsWith("= true"))).toEqual(["code_mode_host = true", "image_generation = true"]);
    expect(features).toEqual(expect.arrayContaining(["shell_tool = false", "apps = false", "plugins = false", "hooks = false"]));
    expect(codexImageConfig()).toContain('web_search = "disabled"');
  });

  it("holds the run to the ChatGPT sign-in, as a top-level setting", () => {
    expect(codexImageConfig().split("\n[")[0]!.split("\n")).toContain('forced_login_method = "chatgpt"');
  });

  it("closes the image list with another flag, and names size and references in the prompt", () => {
    expect(codexImageArgs(["/w/a.png", "/w/b.png"])).toEqual(["exec", "--ephemeral", "--skip-git-repo-check", "--json", "-i", "/w/a.png", "-i", "/w/b.png", "-s", "read-only", "-m", "gpt-6.3-astra", "-c", "service_tier=priority", "-c", "model_reasoning_effort=high", "-"]);
    const text = codexImagePrompt({ ...input(["a", "b"]), width: 1200, height: 800 });
    expect(text).toMatch(/3:2.*1200 x 800/); expect(text).toContain("2 attached images"); expect(text.endsWith("\n\na red chair")).toBe(true);
  });
});

describe("a run", () => {
  it("checks the sign-in, sends the prompt on stdin in a private home, and returns the saved PNG", async () => {
    const r = await codexProvider.run(input());
    expect(r).toMatchObject({ mime: "image/png", width: 96, height: 64, model: "codex-images", credits: 0 });
    expect(Buffer.from(r.bytes).equals(readFileSync(png))).toBe(true);
    const [login, exec] = calls();
    expect(login.args).toEqual(["login", "status"]);
    expect([exec.home, exec.link, exec.config]).toEqual([login.home, true, codexImageConfig()]);
    expect(exec.home.startsWith(temp)).toBe(true);
    expect(exec.args.join(" ")).not.toContain("red chair"); expect(exec.stdin).toContain("a red chair");
    for (const c of calls()) expect(c.env.filter((k: string) => /API_KEY|^STASH_/.test(k))).toEqual([]);
  });

  it("hands over four sources under plain names", async () => {
    const files = [1, 2, 3, 4].map((i) => join(root, `a, b ${i}.png`));
    files.forEach((f, i) => writeFileSync(f, "x".repeat(i + 1)));
    await codexProvider.run(input(files));
    const exec = calls()[1];
    expect(exec.images).toEqual([1, 2, 3, 4]);
    expect(exec.args.filter((a: string) => a.endsWith(".png")).map((a: string) => a.split("/").at(-1))).toEqual(["ref-1.png", "ref-2.png", "ref-3.png", "ref-4.png"]);
  });

  it.each([["Logged in using an API key - sk-***", 0], ["Not logged in", 1], ["Logged in using ChatGPT", 1]])("never starts on the sign-in %j (exit %i)", async (login, loginCode) => {
    fake({ login, loginCode });
    await expect(codexProvider.run(input())).rejects.toMatchObject({ code: "provider_auth", beforeSubmit: true });
    expect(calls()).toHaveLength(1);
  });

  it("says so when there is no sign-in or no CLI", async () => {
    rmSync(auth);
    await expect(codexProvider.run(input())).rejects.toMatchObject({ code: "provider_auth", beforeSubmit: true });
    writeFileSync(auth, "{}"); vi.stubEnv("STASH_CODEX_BIN", "/nonexistent/codex");
    await expect(codexProvider.run(input())).rejects.toMatchObject({ code: "provider_auth", beforeSubmit: true });
    expect(calls()).toEqual([]);
  });

  it.each<[string, Plan, string]>([
    ["wrapper alone", { events: [GOOD[0], tool("item.completed", "exec"), GOOD.at(-1)] }, "provider_rejected"],
    ["another tool", { events: [GOOD[0], tool("item.started", "shell")] }, "provider_error"],
    ["a command", { events: [GOOD[0], { type: "item.started", item: { type: "command_execution" } }] }, "provider_error"],
    ["a plan limit", { events: [GOOD[0], { type: "turn.failed", error: { message: "You've hit your usage limit." } }], exit: 1 }, "provider_credits"],
    ["a failed exit", { exit: 1 }, "provider_error"],
    ["an unfinished turn", { events: GOOD.slice(0, -1) }, "provider_error"],
    ["an answer without an image", { events: [GOOD[0], GOOD.at(-1)], file: null }, "provider_rejected"],
    ["a bad thread id", { events: [{ type: "thread.started", thread_id: "../../x" }, ...GOOD.slice(1)] }, "bad_result"],
    ["no saved file", { file: null }, "bad_result"],
    ["a file under another name", { file: "other.png" }, "bad_result"],
  ])("fails on %s", async (_name, p, code) => {
    fake(p);
    await expect(codexProvider.run(input())).rejects.toMatchObject({ code, beforeSubmit: false });
  });

  it("refuses a file that is not a complete PNG", async () => {
    writeFileSync(png, readFileSync(png).subarray(0, 60));
    await expect(codexProvider.run(input())).rejects.toMatchObject({ code: "bad_result" });
  });

  it("stops the CLI when the job is canceled", async () => {
    fake({ hang: true });
    const ctl = new AbortController(), run = codexProvider.run(input([], ctl.signal)), failed = expect(run).rejects.toMatchObject({ code: "canceled" });
    await vi.waitFor(() => expect(calls()).toHaveLength(2), { timeout: 10_000 });
    ctl.abort(); await failed;
  });

  it("kills the CLI at once and removes its home when the server stops", async () => {
    fake({ hang: true, stubborn: true });
    const other = join(temp, "stash-codex-images-other"), run = codexProvider.run(input()), failed = expect(run).rejects.toMatchObject({ code: "canceled", beforeSubmit: false });
    mkdirSync(other);
    await vi.waitFor(() => expect(calls()).toHaveLength(2), { timeout: 10_000 });
    const { pid, home: runHome } = calls()[1], at = Date.now();
    for (const stop of agentGlobals().onExit!) stop();
    expect([existsSync(runHome), existsSync(other)]).toEqual([false, true]);
    await failed;
    // It ignores SIGTERM: a stop with the usual grace would take two seconds.
    expect(Date.now() - at).toBeLessThan(1500);
    expect(() => process.kill(pid, 0)).toThrow();
    rmSync(other, { recursive: true });
  });

  it("does not start while the server is stopping", async () => {
    agentGlobals().shuttingDown = true;
    try { await expect(codexProvider.run(input())).rejects.toMatchObject({ code: "canceled", beforeSubmit: true }); }
    finally { agentGlobals().shuttingDown = false; }
    expect(calls()).toEqual([]);
  });
});

it("lets a retry warning pass when the turn still completes", () => {
  const e = codexImageEvents();
  for (const x of [GOOD[0], { type: "error", message: "Reconnecting" }, ...GOOD.slice(1)]) e.handle(x);
  expect(e.finish(0)).toBe(THREAD);
});
