export interface History<T> { past: T[]; present: T; future: T[] }
export const HISTORY_MAX = 100;
export const historyOf = <T>(present: T): History<T> => ({ past: [], present, future: [] });
export const push = <T>(h: History<T>, next: T): History<T> => (next === h.present ? h : { past: [...h.past, h.present].slice(-HISTORY_MAX), present: next, future: [] });
export const undo = <T>(h: History<T>): History<T> => (h.past.length ? { past: h.past.slice(0, -1), present: h.past.at(-1)!, future: [h.present, ...h.future] } : h);
export const redo = <T>(h: History<T>): History<T> => (h.future.length ? { past: [...h.past, h.present], present: h.future[0]!, future: h.future.slice(1) } : h);
export const canUndo = (h: History<unknown>) => h.past.length > 0;
export const canRedo = (h: History<unknown>) => h.future.length > 0;
