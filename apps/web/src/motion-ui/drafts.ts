import { useCallback, useState } from "react";

// What was typed but not sent or saved, by project. It outlives the page within this tab, because the
// router can leave without a question: a shortcut, a link or the back button.
const kept = new Map<string, Record<string, unknown>>();
export const forgetDrafts = () => kept.clear();

/** Like `useState` for one record of drafts. A change made after the page was left still counts. */
export function useDrafts<T>(name: string) {
  const [value, setValue] = useState(() => (kept.get(name) ?? {}) as Record<string, T>);
  const set = useCallback((change: (all: Record<string, T>) => Record<string, T>) => {
    const next = change((kept.get(name) ?? {}) as Record<string, T>);
    kept.set(name, next);
    setValue(next);
  }, [name]);
  return [value, set] as const;
}
