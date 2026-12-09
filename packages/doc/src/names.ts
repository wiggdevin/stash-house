/** The only wire/storage name grammar. Keep the original canvas and guid grammars. */
export type DocumentIdentity = Readonly<{ name: string; workspaceId: string; canvasId: string; subdocGuid: string | null }>;
export const DOC_NAME_RE = /^workspace:([A-Za-z0-9_-]{1,128}):project:([A-Za-z0-9_-]{1,128})(?::doc:([A-Za-z0-9-]{8,64}))?$/;
export function parseDocumentName(name: string): DocumentIdentity | null {
  const match = DOC_NAME_RE.exec(name);
  if (!match || match[0] !== name) return null;
  return Object.freeze({ name, workspaceId: match[1]!, canvasId: match[2]!, subdocGuid: match[3] ?? null });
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
