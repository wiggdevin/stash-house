/** The OS start time of `pid` as an opaque string, or null when it cannot be read. */
export function startOf(pid: number): string | null;
/** A record of `pid` as it is now: what a later check compares against. */
export function recordOf(pid: number): { pid: number; start: string | null };
