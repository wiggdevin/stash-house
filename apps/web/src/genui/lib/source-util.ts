import { z } from "zod";

export const plainText = (max: number, min = 0) => {
  const base = z.string().max(max).regex(/^[^\p{Cc}]*$/u).refine((s) => s.trim() === s, "trimmed");
  return min > 0 ? base.pipe(z.string().min(min)) : base;
};

export const uniqueIds = (max: number, idMax = 100) =>
  z.array(z.string().min(1).max(idMax)).min(1).max(max).refine((ids) => new Set(ids).size === ids.length, "each frame once");

export function parseRootCall(source: string, names: string, maxLen: number): { root: string; args: unknown[] } | null {
  if (source.length > maxLen) return null;
  const call = new RegExp(`^\\s*root\\s*=\\s*(${names})\\s*\\(([\\s\\S]*)\\)\\s*$`).exec(source);
  if (!call) return null;
  try { const args: unknown = JSON.parse(`[${call[2]}]`); return Array.isArray(args) ? { root: call[1]!, args } : null; }
  catch { return null; }
}

export function parseRootProps<S extends z.ZodTypeAny>(source: string, name: string, keys: readonly string[], schema: S, maxLen: number): z.infer<S> | null {
  const c = parseRootCall(source, name, maxLen);
  if (!c || c.args.length !== keys.length) return null;
  const r = schema.safeParse(Object.fromEntries(keys.map((k, i) => [k, c.args[i]])));
  return r.success ? r.data : null;
}

export const formatRootCall = (name: string, args: readonly unknown[]) => `root = ${name}(${args.map((a) => JSON.stringify(a)).join(", ")})`;
