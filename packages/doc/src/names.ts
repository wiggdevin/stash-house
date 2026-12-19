export type DocumentIdentity = Readonly<{ name: string; workspaceId: string; canvasId: string; subdocGuid: string | null }>;
const DOC_NAME_RE = /^workspace:([A-Za-z0-9_-]{1,128}):project:([A-Za-z0-9_-]{1,128})(?::doc:([A-Za-z0-9-]{8,64}))?$/;
export function parseDocumentName(name: string): DocumentIdentity | null {
  const m = DOC_NAME_RE.exec(name);
  return m && m[0] === name ? Object.freeze({ name, workspaceId: m[1]!, canvasId: m[2]!, subdocGuid: m[3] ?? null }) : null;
}
export function canvasDocName(workspaceId: string, canvasId: string): string {
  const name = `workspace:${workspaceId}:project:${canvasId}`;
  if (!parseDocumentName(name)) throw new Error("invalid canvas document name");
  return name;
}
export function subdocName(workspaceId: string, canvasId: string, subdocGuid: string): string {
  const name = `${canvasDocName(workspaceId, canvasId)}:doc:${subdocGuid}`;
  if (!parseDocumentName(name)) throw new Error("invalid subdocument name");
  return name;
}
export const UPDATE_REFUSED_REASON = "Canvas update refused";
