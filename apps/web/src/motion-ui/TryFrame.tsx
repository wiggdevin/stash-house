import { useMemo, useRef } from "react";
import { SANDBOX, type Preview } from "./preview";
import { useScaled } from "./ResultFrame";

/** The piece as its visitors use it. The editor sends it nothing and hears nothing from it. */
export function TryFrame({ preview }: { preview: Preview }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const html = useMemo(() => preview.live(), [preview]);
  useScaled(frame, preview.spec.width);
  return <div className="absolute inset-0 overflow-hidden">
    <iframe ref={frame} aria-label="Component to try" sandbox={SANDBOX} width={preview.spec.width} height={preview.spec.height} srcDoc={html}
      className="absolute left-0 top-0 max-w-none origin-top-left border-0 scheme-light" />
  </div>;
}
