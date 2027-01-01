import { RESTYLE_MARKS, type RestyleScores } from "@stash/schema";
import { DecoderUnavailableError, pixelStage } from "@/insights-server/pixels";
import { hexToOklab, labDistance } from "@/insights-server/vision";
import { judge, JudgeError } from "./judge";

type Palette = ReadonlyArray<{ hex: string; weight: number }>;
/** NEAR: the distance kmeansPalette already treats as one colour to a viewer. FAR: nothing in common. Both measured; do not tune. */
const NEAR = 0.05, FAR = 0.25;

function covered(a: Palette, b: Palette): number {
  const labs = b.map((y) => hexToOklab(y.hex)), total = a.reduce((n, x) => n + x.weight, 0);
  if (!labs.length || !(total > 0)) return 0;
  return a.reduce((n, x) => {
    const lab = hexToOklab(x.hex), d = Math.min(...labs.map((y) => labDistance(lab, y)));
    return n + x.weight * Math.max(0, 1 - Math.max(0, d - NEAR) / (FAR - NEAR));
  }, 0) / total;
}
/** How much of each palette is found in the other: the lower of the two. Colours only; it says nothing about type or shapes. */
export const colourScore = (result: Palette, style: Palette): number => Math.min(1, covered(result, style), covered(style, result));

/** Never throws: a result that is already paid for must not fail because it could not be scored. */
export async function scoreRestyle(files: { layout: string; style: string; result: string }, askJudge: boolean): Promise<RestyleScores> {
  const notes: string[] = [];
  const colour = Promise.all([pixelStage(files.result), pixelStage(files.style)]).then(([r, s]) => {
    const score = colourScore(r.palette, s.palette);
    return { score, pass: score >= RESTYLE_MARKS.colour };
  }).catch((e: unknown) => { notes.push(e instanceof DecoderUnavailableError ? "Colours were not checked: ffmpeg is not installed on this machine." : "Colours were not checked: a picture could not be read."); return null; });
  const looks = askJudge
    ? judge(files).catch((e: unknown) => { notes.push(`Layout and look were not checked: ${e instanceof JudgeError ? e.message : "the check failed"}.`); return null; })
    : (notes.push("Layout and look were not checked."), Promise.resolve(null));
  const [c, j] = await Promise.all([colour, looks]);
  const layout = j && { score: j.layout, pass: j.layout >= RESTYLE_MARKS.layout }, look = j && { score: j.look, pass: j.look >= RESTYLE_MARKS.look };
  return { colour: c, layout, look, matches: !!(c?.pass && layout?.pass && look?.pass), judge: j?.model ?? null, note: notes.join(" ") || null };
}
