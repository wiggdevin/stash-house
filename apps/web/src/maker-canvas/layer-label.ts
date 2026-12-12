/**
 * 3z WARN 12: the name a person sees for a layer. Engine slot layers keep their stored names (the storyboard still
 * picker and the app screen engine find them by name); the Inspector shows a plain name instead.
 */
const STATUS_BAR: Record<string, string> = { time: "Time", battery: "Battery", "battery-level": "Battery level" };

export function layerLabel(name: string): string {
  if (name === "ad.headline") return "Headline";
  if (name === "ad.subline") return "Subline";
  if (name === "ad.cta") return "Call to action";
  if (name === "ad.cta.pill") return "Button background";
  if (name === "ad.background") return "Background";
  if (name === "ad.scrim") return "Overlay";
  if (name === "sb.still") return "Still image";
  const bar = /^app\.statusbar\.(.+)$/.exec(name)?.[1];
  if (bar) {
    const signal = /^signal-(\d+)$/.exec(bar)?.[1];
    return `Status bar · ${signal ? `Signal bar ${signal}` : (STATUS_BAR[bar] ?? bar)}`;
  }
  return name;
}
