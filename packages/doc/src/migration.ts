/** Offline canvas migration, in the existing Yjs-owning package. */
import * as Y from "yjs";

export function canvasMigrationState(updates: Uint8Array[]): { merged: Uint8Array; title: string | null } {
  const merged=Y.mergeUpdates(updates);
  const doc=new Y.Doc();
  try {
    Y.applyUpdate(doc,merged);
    const title=doc.getMap("meta").get("title");
    return {merged,title:typeof title==="string"&&title.trim()?title:null};
  } finally { doc.destroy(); }
}
