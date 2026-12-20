import { existsSync, mkdirSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CANVAS_UPDATE_SCHEMA, checkSyncGrant, ensurePersonalOwner, getIdentityStore, getStore, mintSyncGrant } from "@stash/data";
import { canvasDocName } from "@stash/doc";
import { startSyncServer, type SyncServerHandle, type SyncServerOptions } from "../src/server";

export function fixtureGrant(canvasId: string) {
  const identity = getIdentityStore(), scope = ensurePersonalOwner(identity);
  getStore(scope).registerCanvas(canvasId, canvasId);
  const grant = mintSyncGrant(identity, { ...scope, canvasId, purpose: "browser", sessionId: null, jobId: null }, "open")!;
  return { ...grant, name: canvasDocName(scope.workspaceId, canvasId), checked: checkSyncGrant(identity, grant.token, "open")! };
}

function reclaimDeadLock(lock: string): boolean {
  let entries: string[];
  try { entries = readdirSync(lock); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return true; throw e; }
  if (entries.length !== 1 || !/^pid-[1-9][0-9]*$/.test(entries[0]!)) return false;
  const owner = entries[0]!, pid = Number(owner.slice(4));
  if (!Number.isSafeInteger(pid)) return false;
  try { process.kill(pid, 0); return false; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") return false; }
  try { unlinkSync(join(lock, owner)); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
  rmdirSync(lock);
  return true;
}

/** The ports reserveTestPort walks, in order. Suites that must avoid them read this list. */
export const FIXTURE_PORTS: readonly number[] = [5540, 5541, 5542, 5543, 5544, 5545];

export const testPortRoot = () => "/tmp/stash-house-test-ports";

/**
 * How long reserveTestPort waits for a free fixture port: well past a busy suite's lease turnover, and safely under the
 * 120 s budget of the longest tests that take one. A hook with a shorter budget of its own still ends at that budget.
 */
export const TEST_PORT_WAIT_MS = 90_000;

export async function reserveTestPort(root = testPortRoot(), waitMs = TEST_PORT_WAIT_MS): Promise<{ port: number; release: () => void }> {
  mkdirSync(root, { recursive: true });
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    for (const port of FIXTURE_PORTS) {
      const lock = join(root, "test-port-" + port);
      try { mkdirSync(lock); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        if (!reclaimDeadLock(lock)) continue;
        try { mkdirSync(lock); } catch (race) { if ((race as NodeJS.ErrnoException).code === "EEXIST") continue; throw race; }
      }
      const owner = join(lock, "pid-" + process.pid);
      writeFileSync(owner, String(process.pid), { flag: "wx" });
      return { port, release: () => { unlinkSync(owner); rmdirSync(lock); } };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("isolated test ports unavailable");
}

export async function startTestSync(opts: Omit<SyncServerOptions, "port">): Promise<SyncServerHandle> {
  const identity = opts.identity ?? getIdentityStore();
  if (!existsSync(opts.dbPath)) { const db = new DatabaseSync(opts.dbPath); db.exec(CANVAS_UPDATE_SCHEMA); db.close(); }
  const lease = await reserveTestPort();
  try {
    const server = await startSyncServer({ ...opts, identity, port: lease.port });
    let stopped = false;
    return { ...server, async stop() { if (stopped) return; stopped = true; try { await server.stop(); } finally { lease.release(); } } };
  } catch (e) { lease.release(); throw e; }
}

export async function withFixtureDoc<T>(hocus: SyncServerHandle["hocuspocus"], canvasId: string, fn: (doc: import("yjs").Doc) => T): Promise<T> {
  const { withDoc } = await import("../src/server");
  const grant = fixtureGrant(canvasId);
  return withDoc(hocus, grant.name, grant.checked, fn);
}
