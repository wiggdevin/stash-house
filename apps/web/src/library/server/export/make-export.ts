import type { StoreScope } from "@stash/schema";
/**
 * Export one make's frame to PNG, JPG or PDF: headless Chromium loads our own `/export/frame/...` page (loopback,
 * scripts off), the bytes land under `store/makes/<makeId>/`, and the make records the output. Server only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MakeRevConflict, MakeStore, getStore, makePath } from "@stash/data";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import { MULTI_FRAME_MAKE_TYPES, type ExportFrameInput, type Make, type MakeOutput } from "@stash/schema";
import { FileJournal } from "./file-journal";
import { linkFrameToMake, readFrame, type FrameSnapshot } from "./frame-source";
import { frameProvenance } from "./sheet-provenance";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { holdSnapshot, withHeld } from "@/maker/motion/server/snapshots";

/** A make that cannot export as asked (frame gone: 404). Other failures keep renderPage's own error classes. */
export class MakeExportError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
  ) {
    super(message);
  }
}

export type ExportDeps = {
  render?: typeof renderPage;
  read?: (canvasId: string, frameId: string) => Promise<FrameSnapshot | null>;
  link?: typeof linkFrameToMake;
  makes?: MakeStore;
  now?: () => Date;
  /** A save-back owns the file and commits its output row with the item. */
  journal?: FileJournal;
};

/**
 * The export page URL on this app's own loopback origin; `t` (seconds) poses a motion frame at that time; `snap` names
 * a held copy of the frame (snapshots.ts) for the page to draw instead of the live canvas.
 */
export function framePageUrl(origin: string, canvasId: string, frameId: string, t?: number, snap?: string): string {
  const url = new URL(`/export/frame/${encodeURIComponent(canvasId)}/${encodeURIComponent(frameId)}`, origin);
  if (t !== undefined) url.searchParams.set("t", String(Math.round(t * 1000) / 1000));
  if (snap) url.searchParams.set("snap", snap);
  return url.toString();
}

/**
 * MakeOutput.rev is at least 1 but a new make starts at rev 0, so the first output would not parse.
 * Bump a rev-0 make once before its first output (integrator request: start makes at rev 1 or let outputs carry 0).
 * Exported for routes that add outputs themselves (a motion make keeps its steps in Yjs and stays at rev 0).
 */
export function readyForOutput(makes: MakeStore, make: Make): Make {
  if (make.rev > 0) return make;
  try {
    return makes.update(make.id, {}, { expectRev: 0, bumpRev: true });
  } catch (e) {
    if (e instanceof MakeRevConflict) return makes.get(make.id)!;
    throw e;
  }
}

export async function exportMake(storeScope: StoreScope, make: Make, input: ExportFrameInput & { expectFrame?: string }, origin: string, deps: ExportDeps = {}): Promise<{ make: Make; output: MakeOutput }> {
  const makes = deps.makes ?? new MakeStore(getStore(storeScope));
  // Any frame of a multi-frame make (shot 2, screen 2) by its node `makeId`; default the make's own frame.
  const frameId = input.frameId ?? make.frameId;
  const snap = await (deps.read ?? readFrame)(make.canvasId, frameId);
  const frameFingerprint = snap && (input.format !== "pdf" || input.expectFrame)
    ? motionFingerprint(snap.frame, snap.children) : undefined;
  if (input.expectFrame && frameFingerprint !== input.expectFrame) {
    throw new MakeExportError("The frame is still syncing. Wait for sync, then try again.", 409);
  }
  if (!snap) throw new MakeExportError("the make's frame is no longer on its canvas", 404);
  // A page view (S3a-2a decision 10) has no layers: its PNG would be blank. The site export covers every page.
  if (snap.frame.makeType === "site" && typeof snap.frame.sitePage === "string") {
    throw new MakeExportError("that frame is a page view of a site; export the site from its own frame", 409);
  }
  if (frameId !== make.frameId && snap.frame.makeId !== make.id) throw new MakeExportError("that frame is not part of this make", 404);
  // A further frame of a multi-frame make (shot 2) that got a make of its own must not be relinked away from its board.
  const owner = snap.frame.makeId && snap.frame.makeId !== make.id ? makes.get(snap.frame.makeId) : null;
  if (owner && owner.canvasId === make.canvasId && (MULTI_FRAME_MAKE_TYPES as readonly string[]).includes(owner.makeType)) {
    throw new MakeExportError(`that frame belongs to make ${owner.id}; export it through that make`, 409);
  }
  const width = Math.round(snap.frame.width);
  const height = Math.round(snap.frame.height);
  const scale = input.scale ?? 1;
  // The page draws this one read of the frame (verify R1): a motion poster's fingerprint below, and a save's sources,
  // are of the pixels in the file, whatever is edited (or edited and undone) during the screenshot.
  const token = holdSnapshot(make.canvasId, frameId, snap);
  const result = await withHeld(token, () =>
    (deps.render ?? renderPage)({
      url: framePageUrl(origin, make.canvasId, frameId, input.t, token),
      width,
      height,
      format: input.format,
      scale,
      quality: input.format === "jpg" ? input.quality : undefined,
      javaScript: false,
    }),
  );
  if (result.bytes.byteLength === 0) throw new ExportLimitError("the export produced no bytes");
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const suffix = deps.journal ? `-${deps.journal.id}` : "";
  const { abs, mediaPath } = makePath(make.id, `export-${stamp}-${scale}x${suffix}.${input.format}`,storeScope);
  mkdirSync(dirname(abs), { recursive: true });
  deps.journal?.touch(abs);
  writeFileSync(abs, result.bytes);
  const provenance = frameProvenance(snap, make.madeFrom);
  const file = {
    kind: input.format,
    media: { root: "store" as const, path: mediaPath },
    ...(input.format !== "pdf" ? { frameFingerprint } : {}),
    width: input.format === "pdf" ? width : width * scale,
    height: input.format === "pdf" ? height : height * scale,
    bytes: result.bytes.byteLength,
    ...(provenance ? { provenance } : {}),
  };
  let next = make;
  let output: MakeOutput;
  if (deps.journal) {
    output = deps.journal.addOutput(make.rev, file);
  } else {
    readyForOutput(makes, make);
    next = makes.addOutput(make.id, file);
    output = next.outputs.at(-1)!;
  }
  // A motion poster records the frame state it shows, so save uses it only while the frame still matches (3z B1).
  if (make.makeType === "motion" && !deps.journal) {
    const cur = next.spec ?? {};
    const motion = (cur.motion ?? {}) as Record<string, unknown>;
    next = makes.update(make.id, { spec: { ...cur, motion: { ...motion, poster: { path: mediaPath, fingerprint: motionFingerprint(snap.frame, snap.children) } } } });
  }
  if (frameId === make.frameId && snap.frame.makeId !== make.id) await (deps.link ?? linkFrameToMake)(make.canvasId, make.frameId, make.id).catch(() => undefined);
  return { make: next, output };
}
