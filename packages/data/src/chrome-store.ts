import { CanvasChromeConfigSchema, type CanvasChromeConfig } from "@stash/schema";
import type { Store } from "./store";
import { nowIso } from "./util";

type Row = Record<string, unknown>;

export class ChromeStore {
  constructor(readonly store: Store) {}

  get(scopeKey = "default"): CanvasChromeConfig | null {
    this.store.ensureAgentFirstTables();
    const row = this.store
      .prepare("SELECT config_json, updated_at FROM chrome_configs WHERE workspace_id = :workspace AND scope_key = ?")
      .get(scopeKey) as Row | undefined;
    if (!row) return null;
    const parsed = CanvasChromeConfigSchema.parse(JSON.parse(String(row.config_json)));
    return { ...parsed, updatedAt: parsed.updatedAt ?? String(row.updated_at) };
  }

  set(config: CanvasChromeConfig, scopeKey = "default"): CanvasChromeConfig {
    this.store.ensureAgentFirstTables();
    const updatedAt = nowIso();
    const parsed = CanvasChromeConfigSchema.parse({ ...config, updatedAt });
    this.store
      .prepare(
        "INSERT INTO chrome_configs (workspace_id, scope_key, config_json, updated_at) VALUES (:workspace, ?, ?, ?) ON CONFLICT(workspace_id, scope_key) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at",
      )
      .run(scopeKey, JSON.stringify(parsed), updatedAt);
    return parsed;
  }

  reset(scopeKey = "default"): boolean {
    this.store.ensureAgentFirstTables();
    const res = this.store
      .prepare("DELETE FROM chrome_configs WHERE workspace_id = :workspace AND scope_key = ?")
      .run(scopeKey);
    return Number(res.changes) > 0;
  }
}
