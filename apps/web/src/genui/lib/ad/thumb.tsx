"use client";
import { ScopedImg } from "@/lib/auth/scoped-tags";
/**
 * A small, static drawing of an ad layout (the composer's node plan) for the contact sheet. Boxes are percentages of
 * the frame and type is in container-width units, so one drawing fits any tile width without measuring. Media only
 * through `mediaUrl()`; text renders as text. It is a preview: nothing here writes to the canvas.
 */
import type { AdLayout } from "@stash/maker/ad";
import { mediaUrl, type NodePlan } from "@stash/schema";
import type { CSSProperties } from "react";
import { cssFamily, fontFamilyFor } from "@/maker/node-css";

const pct = (n: number, of: number) => `${(n / of) * 100}%`;

function node(n: NodePlan, W: number, H: number, i: number) {
  const box: CSSProperties = { position: "absolute", left: pct(n.x, W), top: pct(n.y, H), width: pct(n.width, W), height: pct(n.height, H) };
  if (n.type === "shape") {
    return <span key={i} style={{ ...box, background: n.style.fill ?? "transparent", borderRadius: `${(n.style.radius / W) * 100}cqw`, opacity: n.style.opacity ?? 1 }} />;
  }
  if (n.type === "layer") {
    return (
      // eslint-disable-next-line @next/next/no-img-element -- a local library file through mediaUrl(), drawn tiny
      <ScopedImg key={i} alt="" draggable={false} src={mediaUrl(n.asset.media)} style={{ ...box, objectFit: n.fit, borderRadius: `${(n.radius / W) * 100}cqw` }} />
    );
  }
  if (n.type === "text") {
    const s = n.style;
    const family = s.fontItemId ? `"${fontFamilyFor(s.fontItemId)}", ${cssFamily(s.fontFamily)}` : cssFamily(s.fontFamily);
    return (
      <span
        key={i}
        style={{
          ...box,
          overflow: "hidden",
          color: s.color,
          fontFamily: family,
          fontSize: `${(s.fontSize / W) * 100}cqw`,
          fontWeight: s.fontWeight,
          lineHeight: s.lineHeight,
          letterSpacing: `${s.letterSpacing}em`,
          textAlign: s.align,
          textTransform: s.textTransform ?? "none",
          overflowWrap: "break-word",
        }}
      >
        {n.text}
      </span>
    );
  }
  return <span key={i} style={{ ...box, background: n.hex }} />;
}

export function AdThumb({ layout, width, height, label }: { layout: AdLayout; width: number; height: number; label: string }) {
  return (
    <div
      role="img"
      aria-label={label}
      data-testid="ad-sheet-thumb"
      className="relative w-full overflow-hidden rounded-md shadow-[inset_0_0_0_1px_rgb(255_255_255/.12)] select-none"
      style={{ aspectRatio: `${width} / ${height}`, background: layout.background, containerType: "inline-size" }}
    >
      {layout.plan.map((n, i) => node(n, width, height, i))}
    </div>
  );
}
