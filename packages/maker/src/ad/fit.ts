/**
 * Text fitting without a DOM: an average-advance estimate (0.56 em for Latin sans) with greedy word wrap. It errs
 * large on purpose (text boxes on the canvas wrap; a little slack is better than clipped type).
 */
export const ADVANCE_EM = 0.56;

export function lineCount(text: string, size: number, width: number): number {
  const perLine = Math.max(1, Math.floor(width / (size * ADVANCE_EM)));
  let lines = 0;
  for (const para of text.split("\n")) {
    let len = 0;
    lines++;
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const w = word.length;
      if (len === 0) len = w;
      else if (len + 1 + w <= perLine) len += 1 + w;
      else {
        lines++;
        len = w;
      }
      while (len > perLine) {
        lines++;
        len -= perLine;
      }
    }
  }
  return lines;
}

/** Largest whole size in [min, max] whose wrapped text fits the box; min when nothing fits. */
export function fitText(text: string, box: { width: number; height: number }, max: number, min: number, lineHeight: number): { size: number; lines: number } {
  for (let size = Math.floor(max); size > min; size -= Math.max(1, Math.floor(size / 24))) {
    const lines = lineCount(text, size, box.width);
    if (lines * size * lineHeight <= box.height) return { size, lines };
  }
  return { size: min, lines: lineCount(text, min, box.width) };
}
