import { useCallback, useState } from "react";

// What was typed but not sent or saved, by project. It lives as long as the tab: the way back is a new page
// load. What the browser can't store (a chosen file, or anything when it refuses) only lasts as long as this page.
const unstored = new Map<string, Record<string, unknown>>();
const place = (name: string) => `stash.motion.${name}`;
const holdsFile = (value: unknown) => value instanceof File || (!!value && typeof value === "object" && Object.values(value).some(v => v instanceof File));

function read(name: string): Record<string, unknown> {
  let stored: unknown;
  try { stored = JSON.parse(sessionStorage.getItem(place(name)) ?? "{}"); } catch { /* No store, or not ours. */ }
  return { ...(stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}), ...unstored.get(name) };
}
function write(name: string, all: Record<string, unknown>) {
  const rows = Object.entries(all);
  try {
    sessionStorage.setItem(place(name), JSON.stringify(Object.fromEntries(rows.filter(([, v]) => !holdsFile(v)))));
    unstored.set(name, Object.fromEntries(rows.filter(([, v]) => holdsFile(v))));
  } catch {
    try { sessionStorage.removeItem(place(name)); } catch { /* No store at all. */ }
    unstored.set(name, all);
  }
}
/** Whether a reload would lose any of it. */
export const losable = (name: string) => Object.values(unstored.get(name) ?? {}).some(v => v !== "");
export function forgetDrafts() {
  unstored.clear();
  sessionStorage.clear();
}

/** Like `useState` for one record of drafts. A change made after the page was left still counts. */
export function useDrafts<T>(name: string) {
  const [value, setValue] = useState(() => read(name) as Record<string, T>);
  const set = useCallback((change: (all: Record<string, T>) => Record<string, T>) => {
    const next = change(read(name) as Record<string, T>);
    write(name, next);
    setValue(next);
  }, [name]);
  return [value, set] as const;
}
