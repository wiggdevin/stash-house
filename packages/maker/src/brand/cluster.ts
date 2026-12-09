/**
 * A palette from many items' stored colours: each item lists its colours most dominant first, so earlier colours
 * weigh more. Colours closer than CLUSTER_DISTANCE in OKLab merge; each cluster keeps its heaviest real colour
 * (never an averaged, invented one).
 */
import { hexToOklch, parseHex, toHex } from "../color";

export const CLUSTER_DISTANCE = 0.06;

const lab = (hex: string) => {
  const { l, c, h } = hexToOklch(hex);
  return [l, c * Math.cos((h * Math.PI) / 180), c * Math.sin((h * Math.PI) / 180)] as const;
};
const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);

export type Cluster = { hex: string; weight: number; count: number };

/** Clusters of the given colour lists, heaviest first, at most `max`. Invalid hex values are skipped. */
export function clusterColors(lists: readonly (readonly string[])[], max = 8): Cluster[] {
  const votes = new Map<string, number>();
  for (const list of lists) {
    list.slice(0, 8).forEach((raw, i) => {
      let hex: string;
      try {
        hex = toHex(parseHex(raw.slice(0, 7)));
      } catch {
        return;
      }
      votes.set(hex, (votes.get(hex) ?? 0) + 1 / (i + 1));
    });
  }
  const sorted = [...votes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const clusters: (Cluster & { at: readonly number[] })[] = [];
  for (const [hex, w] of sorted) {
    const at = lab(hex);
    const near = clusters.find((c) => dist(c.at, at) < CLUSTER_DISTANCE);
    if (near) {
      near.weight += w;
      near.count++;
    } else clusters.push({ hex, weight: w, count: 1, at });
  }
  return clusters
    .sort((a, b) => b.weight - a.weight)
    .slice(0, max)
    .map(({ hex, weight, count }) => ({ hex, weight: Math.round(weight * 1000) / 1000, count }));
}
