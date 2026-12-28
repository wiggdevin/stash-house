/** Mean structural similarity of two grey frames over 8x8 windows, every 4 px. A diagnostic only: it never decides a pass. */
export function ssim(a: Uint8Array, b: Uint8Array, w: number, h: number): number {
  const C1 = 6.5025, C2 = 58.5225, N = 64; let sum = 0, n = 0;
  for (let y = 0; y + 8 <= h; y += 4) for (let x = 0; x + 8 <= w; x += 4) {
    let sa = 0, sb = 0, aa = 0, bb = 0, ab = 0;
    for (let j = 0; j < 8; j++) for (let p = (y + j) * w + x, e = p + 8; p < e; p++) { const u = a[p]!, v = b[p]!; sa += u; sb += v; aa += u * u; bb += v * v; ab += u * v; }
    const ma = sa / N, mb = sb / N, va = aa / N - ma * ma, vb = bb / N - mb * mb, c = ab / N - ma * mb;
    sum += ((2 * ma * mb + C1) * (2 * c + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2)); n++;
  }
  return n ? sum / n : 0;
}
