const LABELS: Record<string, string> = {
  "ad.headline": "Headline", "ad.subline": "Subline", "ad.cta": "Call to action",
  "ad.cta.pill": "Button background", "ad.background": "Background", "ad.scrim": "Overlay", "sb.still": "Still image",
};
const STATUS_BAR: Record<string, string> = { time: "Time", battery: "Battery", "battery-level": "Battery level" };

export function layerLabel(name: string): string {
  if (LABELS[name]) return LABELS[name];
  const bar = /^app\.statusbar\.(.+)$/.exec(name)?.[1];
  if (!bar) return name;
  const signal = /^signal-(\d+)$/.exec(bar)?.[1];
  return `Status bar · ${signal ? `Signal bar ${signal}` : (STATUS_BAR[bar] ?? bar)}`;
}
