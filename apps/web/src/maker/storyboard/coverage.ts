import { shotTypeLabel } from "./labels";
import type { Shot } from "./model";

export interface CoverageFlag { id: string; kind: "missing" | "repeated" | "empty"; text: string; frameId: string | null }

const typeWord = (t: string) => (t === "pov" ? "POV" : shotTypeLabel(t).toLowerCase());

export function coverageFlags(shots: readonly Shot[]): CoverageFlag[] {
  const out: CoverageFlag[] = [];
  if (shots.length >= 3) {
    if (!shots.some((s) => s.shotType === "wide")) out.push({ id: "missing-wide", kind: "missing", text: "No wide shot: nothing sets the scene.", frameId: null });
    if (!shots.some((s) => s.shotType === "close" || s.shotType === "insert")) out.push({ id: "missing-close", kind: "missing", text: "No close-up or insert: nothing up close.", frameId: null });
  }
  const seen = new Map<string, number>();
  shots.forEach((s, i) => {
    const prev = shots[i - 1];
    if (prev && prev.shotType === s.shotType && prev.shotCamera === s.shotCamera)
      out.push({ id: `jump-${s.id}`, kind: "repeated", text: `Shots ${i} and ${i + 1} are both ${typeWord(s.shotType)}, same camera: a jump cut.`, frameId: s.id });
    const key = s.caption.trim().toLowerCase();
    if (!key) out.push({ id: `empty-${s.id}`, kind: "empty", text: `Shot ${i + 1} has no caption.`, frameId: s.id });
    else if (seen.has(key)) out.push({ id: `same-${s.id}`, kind: "repeated", text: `Shots ${seen.get(key)! + 1} and ${i + 1} have the same caption.`, frameId: s.id });
    else seen.set(key, i);
  });
  return out;
}
