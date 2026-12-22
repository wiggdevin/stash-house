// Shared setup for insight flow tests: a fixture library with remote-only rows (never analysed), extension saves with
// synthetic pictures, and the fake model. Call `useInsightHome()` at module top before importing app modules.
import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { vi } from "vitest";
import type { StoreScope } from "@stash/schema";

export function useInsightHome(prefix: string): string {
  const home = mkdtempSync(join(dirname(process.env.STASH_DB!), `${prefix}-`));
  writeFileSync(join(home, "library.json"), JSON.stringify({
    version: 1, generated: "fixture", boards: [{ id: "lib", title: "Library board" }],
    items: [
      { id: "lib-red", source: "fixture", boards: ["lib"], title: "Red poster", tags: ["poster"], kind: "image", file: null, remote: "https://example.test/r.jpg", poster: null, width: 10, height: 10, sourceUrl: "https://example.test/r", colors: ["#C0392B"] },
    ],
  }));
  vi.stubEnv("STASH_DATA_HOME", home);
  return home;
}

export async function saver(scope: StoreScope) {
  const { getStore, createCredential } = await import("@stash/data");
  const { saveFromExtension } = await import("@/ext-server/saves");
  const { credential } = createCredential(getStore(scope), { kind: "extension", name: `t-${randomUUID().slice(0, 6)}`, browser: "chrome", scopes: ["saves:create"] });
  return (pageTitle: string, bytes: Uint8Array) => saveFromExtension(scope, credential, {
    kind: "image", pageUrl: "https://www.pinterest.com/pin/1/", pageTitle, method: "menu", clientSaveId: randomUUID(), extVersion: "1.0.0",
  }, bytes).item;
}

export const URL_BASE = "http://127.0.0.1:5591/api/";
