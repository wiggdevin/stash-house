// Local stdio adapter for an approved companion run.
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const settings = JSON.parse(readFileSync(process.env.STASH_CONNECT_SETTINGS, "utf8"));
const endpoint = new URL("/api/agent/connect/mcp", settings.origin);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let msg;
  try {
    msg = JSON.parse(line);
    const res = await fetch(endpoint, { method: "POST", redirect: "error", signal: AbortSignal.timeout(15000), headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + settings.token }, body: JSON.stringify(msg) });
    if (res.status === 202 || res.status === 204) continue;
    if (!res.ok) throw Error("Stash House connection refused the request");
    process.stdout.write(JSON.stringify(await res.json()) + "\n");
  } catch {
    if (msg?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Stash House connection unavailable" } }) + "\n");
  }
}
