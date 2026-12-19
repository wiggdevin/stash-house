import { ComponentArtifactSchema, type ComponentArtifact, type ComponentRuntime } from "@stash/schema";
import type { Store } from "./store";
import { nowIso, uid } from "./util";

type Row = Record<string, unknown>;

export interface CreateComponentInput {
  id?: string;
  title: string;
  runtime: ComponentRuntime;
  code: string;
  css?: string;
  propsSchema?: Record<string, unknown>;
  defaultProps?: Record<string, unknown>;
  sourceItemId?: string | null;
  interactionModel?: Record<string, unknown> | null;
}

export interface UpdateComponentPatch {
  title?: string;
  runtime?: ComponentRuntime;
  code?: string;
  css?: string;
  propsSchema?: Record<string, unknown>;
  defaultProps?: Record<string, unknown>;
  sourceItemId?: string | null;
  interactionModel?: Record<string, unknown> | null;
}

function toArtifact(r: Row): ComponentArtifact {
  const base: Record<string, unknown> = {
    id: String(r.id),
    title: String(r.title),
    version: Number(r.version),
    runtime: String(r.runtime),
    code: String(r.code),
    css: String(r.css ?? ""),
    sourceItemId: r.source_item_id == null ? null : String(r.source_item_id),
    interactionModel: r.interaction_model_json == null ? null : JSON.parse(String(r.interaction_model_json)),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
  if (r.props_schema_json != null) base.propsSchema = JSON.parse(String(r.props_schema_json));
  if (r.default_props_json != null) base.defaultProps = JSON.parse(String(r.default_props_json));
  return ComponentArtifactSchema.parse(base);
}

export class ComponentStore {
  constructor(readonly store: Store) {}

  list(limit = 50): ComponentArtifact[] {
    this.store.ensureAgentFirstTables();
    const n = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.store
      .prepare(
        "SELECT * FROM component_artifacts WHERE workspace_id = :workspace ORDER BY updated_at DESC, rowid DESC LIMIT ?",
      )
      .all(n) as Row[];
    return rows.map(toArtifact);
  }

  get(id: string): ComponentArtifact | null {
    this.store.ensureAgentFirstTables();
    const row = this.store
      .prepare("SELECT * FROM component_artifacts WHERE workspace_id = :workspace AND id = ?")
      .get(id) as Row | undefined;
    return row ? toArtifact(row) : null;
  }

  create(input: CreateComponentInput): ComponentArtifact {
    this.store.ensureAgentFirstTables();
    const now = nowIso();
    const artifact = ComponentArtifactSchema.parse({
      id: input.id ?? uid("cmp"),
      title: input.title,
      version: 1,
      runtime: input.runtime,
      code: input.code,
      css: input.css ?? "",
      ...(input.propsSchema !== undefined ? { propsSchema: input.propsSchema } : {}),
      ...(input.defaultProps !== undefined ? { defaultProps: input.defaultProps } : {}),
      sourceItemId: input.sourceItemId ?? null,
      interactionModel: input.interactionModel ?? null,
      createdAt: now,
      updatedAt: now,
    });
    this.store
      .prepare(
        `INSERT INTO component_artifacts (
          id, workspace_id, title, version, runtime, code, css,
          props_schema_json, default_props_json, source_item_id, interaction_model_json,
          created_at, updated_at
        ) VALUES (?, :workspace, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        artifact.id,
        artifact.title,
        artifact.version,
        artifact.runtime,
        artifact.code,
        artifact.css ?? "",
        artifact.propsSchema !== undefined ? JSON.stringify(artifact.propsSchema) : null,
        artifact.defaultProps !== undefined ? JSON.stringify(artifact.defaultProps) : null,
        artifact.sourceItemId ?? null,
        artifact.interactionModel != null ? JSON.stringify(artifact.interactionModel) : null,
        artifact.createdAt,
        artifact.updatedAt,
      );
    return artifact;
  }

  update(id: string, patch: UpdateComponentPatch): ComponentArtifact | null {
    this.store.ensureAgentFirstTables();
    return this.store.transaction(() => {
      const cur = this.get(id);
      if (!cur) return null;
      const propsSchema = patch.propsSchema !== undefined ? patch.propsSchema : cur.propsSchema;
      const defaultProps = patch.defaultProps !== undefined ? patch.defaultProps : cur.defaultProps;
      const next = ComponentArtifactSchema.parse({
        id: cur.id,
        title: patch.title ?? cur.title,
        version: cur.version + 1,
        runtime: patch.runtime ?? cur.runtime,
        code: patch.code ?? cur.code,
        css: patch.css !== undefined ? patch.css : (cur.css ?? ""),
        ...(propsSchema !== undefined ? { propsSchema } : {}),
        ...(defaultProps !== undefined ? { defaultProps } : {}),
        sourceItemId: patch.sourceItemId !== undefined ? patch.sourceItemId : (cur.sourceItemId ?? null),
        interactionModel: patch.interactionModel !== undefined ? patch.interactionModel : (cur.interactionModel ?? null),
        createdAt: cur.createdAt,
        updatedAt: nowIso(),
      });
      this.store
        .prepare(
          `UPDATE component_artifacts
           SET title = ?, version = ?, runtime = ?, code = ?, css = ?,
               props_schema_json = ?, default_props_json = ?, source_item_id = ?,
               interaction_model_json = ?, updated_at = ?
           WHERE workspace_id = :workspace AND id = ?`,
        )
        .run(
          next.title,
          next.version,
          next.runtime,
          next.code,
          next.css ?? "",
          next.propsSchema !== undefined ? JSON.stringify(next.propsSchema) : null,
          next.defaultProps !== undefined ? JSON.stringify(next.defaultProps) : null,
          next.sourceItemId ?? null,
          next.interactionModel != null ? JSON.stringify(next.interactionModel) : null,
          next.updatedAt,
          id,
        );
      return next;
    });
  }

  delete(id: string): boolean {
    this.store.ensureAgentFirstTables();
    const res = this.store
      .prepare("DELETE FROM component_artifacts WHERE workspace_id = :workspace AND id = ?")
      .run(id);
    return Number(res.changes) > 0;
  }
}
