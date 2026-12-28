/** Every file the copied databases name, so a backup can prove that none of them is missing from it. */
import { createRequire } from "node:module";

// Plain Node cannot load the schema package, so its upload pattern is repeated here; backup.test.ts compares the two.
export const UPLOAD = "uploads\\/u_[0-9a-f]{32}\\.(?:jpeg|jpg|png|webp|gif|avif|mp4|webm|mov)";
const MEDIA = `(?:${UPLOAD}|makes\\/m_[0-9a-f]{32}(?:\\/[A-Za-z0-9._-]+)*\\/[A-Za-z0-9._-]*\\.[A-Za-z0-9]+)`;
const ANYWHERE = new RegExp(MEDIA, "g"), WHOLE = new RegExp(`^(?:(?:\\/w\\/([A-Za-z0-9_-]+))?\\/media\\/store\\/)?(${MEDIA})$`);
/** Tables whose rows are the library as it stands. Every other table that names a file is history (chats, receipts, undo). */
const CURRENT = new Set(["items", "makes", "make_versions", "motion_projects", "motion_looks", "motion_versions"]);

export const mediaPath = (workspace, rel) => `store/workspaces/${workspace}/${rel}`;
const quoted = (name) => '"' + name.replaceAll('"', '""') + '"';
const tableNames = (db) => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => String(r.name));
const pathsIn = (text) => text.match(ANYWHERE) ?? [];

/** Every text in a column, also inside its JSON. */
function* textsOf(value) {
  let json = null;
  if (/^\s*[[{]/.test(value)) try { json = JSON.parse(value); } catch { /* plain text that starts with a bracket */ }
  if (json === null) { yield value; return; }
  for (const stack = [json]; stack.length;) {
    const v = stack.pop();
    if (typeof v === "string") yield v;
    else if (v && typeof v === "object") for (const x of Object.values(v)) stack.push(x);
  }
}

/** The uploads the database has a row for: path in the backup -> size in bytes. The app serves no other upload. */
export function registeredUploads(db) {
  return new Map(db.prepare("SELECT workspace_id ws, path, bytes FROM uploads WHERE status='ready'").all().map((r) => [mediaPath(r.ws, r.path), Number(r.bytes)]));
}

/** Files named by an id or a revision number, which no search for paths can find: site versions, web reference sets, run journals. */
function derivedFiles(db, tables) {
  const out = [];
  for (const r of db.prepare("SELECT v.workspace_id ws, v.make_id make, v.rev, v.json FROM make_versions v JOIN makes m ON m.workspace_id=v.workspace_id AND m.id=v.make_id WHERE m.make_type='site'").all()) {
    let pages = [];
    try { pages = JSON.parse(String(r.json)).pages ?? []; } catch { /* the app skips a version it cannot read */ }
    for (const page of pages) if (typeof page?.file === "string") out.push({ path: mediaPath(r.ws, `makes/${r.make}/site/r${r.rev}/${page.file}`), by: "make_versions" });
  }
  if (tables.includes("web_ref_sets")) for (const r of db.prepare("SELECT workspace_id ws, id FROM web_ref_sets").all()) out.push({ path: mediaPath(r.ws, `web-refs/${r.id}.json`), by: "web_ref_sets" });
  if (tables.includes("agent_change_marks")) for (const r of db.prepare("SELECT DISTINCT run_id id FROM agent_change_marks").all()) {
    const path = `agent-run-journal/${r.id}.jsonl`;
    out.push({ path, or: `${path}.failed`, by: "agent_change_marks" });
  }
  return out;
}

/**
 * `needed`: files the current library names, which the backup must hold. As in the app, a text there names a file only
 * when it is nothing but that file's path or address: a prompt or a source link that quotes one does not.
 * `mentioned`: files that only such a text, history or a canvas names. The app lets those outlive their file: deleting
 * an item changes no chat and no canvas.
 */
export function namedFiles(db, canvas) {
  const tables = tableNames(db), needed = new Map(), mentioned = new Map(), unreadable = [];
  const add = (map, path, more) => { if (!map.has(path)) map.set(path, { path, ...more }); };
  for (const [path, bytes] of registeredUploads(db)) add(needed, path, { by: "uploads", bytes });
  for (const file of derivedFiles(db, tables)) add(needed, file.path, file);
  for (const table of tables) {
    if (table === "uploads" || !db.prepare(`PRAGMA table_info(${quoted(table)})`).all().some((c) => c.name === "workspace_id")) continue;
    for (const row of db.prepare(`SELECT * FROM ${quoted(table)}`).iterate())
      for (const value of Object.values(row)) if (typeof value === "string") {
        for (const rel of pathsIn(value)) add(mentioned, mediaPath(row.workspace_id, rel), { by: table });
        if (CURRENT.has(table)) for (const text of textsOf(value)) {
          const [, workspace = row.workspace_id, rel] = WHOLE.exec(text) ?? [];
          if (rel && workspace === row.workspace_id) add(needed, mediaPath(workspace, rel), { by: table });
        }
      }
  }
  const Y = createRequire(new URL("../../packages/doc/package.json", import.meta.url))("yjs");
  const updates = canvas.prepare("SELECT data FROM doc_updates WHERE workspace_id=? AND name=? ORDER BY seq");
  for (const { name, ws } of canvas.prepare("SELECT DISTINCT name, workspace_id ws FROM doc_updates WHERE subdoc_guid IS NULL ORDER BY name").all()) {
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, Y.mergeUpdates(updates.all(ws, name).map((r) => r.data)));
      for (const map of doc.share.keys()) for (const rel of pathsIn(JSON.stringify(doc.getMap(map).toJSON()))) add(mentioned, mediaPath(ws, rel), { by: "canvas" });
    } catch { unreadable.push(String(name)); } finally { doc.destroy(); }
  }
  for (const path of needed.keys()) mentioned.delete(path);
  return { needed: [...needed.values()], mentioned: [...mentioned.values()], unreadable };
}
