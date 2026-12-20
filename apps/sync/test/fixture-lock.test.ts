import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { repoRoot } from "@stash/data";
import { FIXTURE_PORTS, TEST_PORT_WAIT_MS, reserveTestPort, testPortRoot } from "./fixture";

it("keeps a live PID lock and reclaims a dead PID lock", async () => {
  const root = mkdtempSync(join(dirname(process.env.STASH_DB!), "test-port-lock-")), dead = spawnSync(process.execPath, ["-e", ""]);
  expect(dead.status).toBe(0);
  const liveLock = join(root, "test-port-5540"), deadLock = join(root, "test-port-5541");
  for (const [lock, pid] of [[liveLock, process.pid], [deadLock, dead.pid]] as const) { mkdirSync(lock); writeFileSync(join(lock, "pid-" + pid), String(pid)); }
  const lease = await reserveTestPort(root);
  try {
    expect(lease.port).toBe(5541);
    expect(readFileSync(join(deadLock, "pid-" + process.pid), "utf8")).toBe(String(process.pid));
    expect(readFileSync(join(liveLock, "pid-" + process.pid), "utf8")).toBe(String(process.pid));
    expect(existsSync(join(deadLock, "pid-" + dead.pid))).toBe(false);
  } finally { lease.release(); }
  expect(existsSync(deadLock)).toBe(false);
});

it("keeps default lock folder outside repo and unaffected by TMPDIR", async () => {
  const before = testPortRoot();
  expect(before.startsWith(repoRoot())).toBe(false);
  const lease = await reserveTestPort();
  try { expect(existsSync(join(before, "test-port-" + lease.port, "pid-" + process.pid))).toBe(true); } finally { lease.release(); }
  vi.stubEnv("TMPDIR", mkdtempSync(join(dirname(process.env.STASH_DB!), "own-tmp-")));
  try { expect(testPortRoot()).toBe(before); } finally { vi.unstubAllEnvs(); }
});

it("waits for a fixture port well past 30 s by default, and safely under the 120 s test budget", () => {
  expect(TEST_PORT_WAIT_MS).toBeGreaterThanOrEqual(60_000);
  expect(TEST_PORT_WAIT_MS).toBeLessThanOrEqual(100_000);
});

it("waits while every fixture port is held by a live process, takes the first one released, and gives up at its deadline", async () => {
  const root = mkdtempSync(join(dirname(process.env.STASH_DB!), "test-port-busy-"));
  const locks = FIXTURE_PORTS.map((port) => join(root, "test-port-" + port));
  for (const lock of locks) { mkdirSync(lock); writeFileSync(join(lock, "pid-" + process.pid), String(process.pid)); }
  await expect(reserveTestPort(root, 250)).rejects.toThrow("isolated test ports unavailable");
  const freed = locks[3]!;
  setTimeout(() => { unlinkSync(join(freed, "pid-" + process.pid)); rmdirSync(freed); }, 300);
  const lease = await reserveTestPort(root, 5_000);
  try { expect(lease.port).toBe(FIXTURE_PORTS[3]); } finally { lease.release(); }
});
