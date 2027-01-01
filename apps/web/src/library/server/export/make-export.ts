import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MakeRevConflict, MakeStore, getStore, makePath } from "@stash/data";
import { ExportLimitError, renderPage } from "@stash/maker/export";
import { MULTI_FRAME_MAKE_TYPES, type ExportFrameInput, type Make, type MakeOutput, type StoreScope } from "@stash/schema";
import { motionFingerprint } from "@/maker/motion/fingerprint";
import { holdSnapshot, withHeld } from "@/maker/motion/server/snapshots";
import { FileJournal } from "./file-journal";
import { linkFrameToMake, readFrame, type FrameSnapshot } from "./frame-source";
import { frameProvenance } from "./sheet-provenance";

export class MakeExportError extends Error { constructor(message: string, readonly status: 404 | 409) { super(message); } }
export type ExportDeps = { render?: typeof renderPage; read?: (canvasId: string, frameId: string) => Promise<FrameSnapshot | null>; link?: typeof linkFrameToMake; makes?: MakeStore; now?: () => Date; journal?: FileJournal };

export function framePageUrl(origin: string, canvasId: string, frameId: string, t?: number, snap?: string): string {
  const url = new URL(`/export/frame/${encodeURIComponent(canvasId)}/${encodeURIComponent(frameId)}`, origin);
  if (t !== undefined) url.searchParams.set("t", String(Math.round(t * 1000) / 1000));
  if (snap) url.searchParams.set("snap", snap);
  return url.toString();
}

export function readyForOutput(makes: MakeStore, make: Make): Make {
  if (make.rev > 0) return make;
  try { return makes.update(make.id, {}, { expectRev: 0, bumpRev: true }); }
  catch (e) { if (e instanceof MakeRevConflict) return makes.get(make.id)!; throw e; }
}

export async function exportMake(storeScope: StoreScope, make: Make, input: ExportFrameInput & { expectFrame?: string }, origin: string, deps: ExportDeps = {}): Promise<{ make: Make; output: MakeOutput }> {
  const makes = deps.makes ?? new MakeStore(getStore(storeScope)), frameId = input.frameId ?? make.frameId;
  const snap = await (deps.read ?? readFrame)(make.canvasId, frameId);
  const frameFingerprint = snap && (input.format !== "pdf" || input.expectFrame) ? motionFingerprint(snap.frame, snap.children) : undefined;
  if (input.expectFrame && frameFingerprint !== input.expectFrame) throw new MakeExportError("The frame is still syncing. Wait for sync, then try again.", 409);
  if (!snap) throw new MakeExportError("the make's frame is no longer on its canvas", 404);
  if (snap.frame.makeType === "site" && typeof snap.frame.sitePage === "string") throw new MakeExportError("that frame is a page view of a site; export the site from its own frame", 409);
  if (frameId !== make.frameId && snap.frame.makeId !== make.id) throw new MakeExportError("that frame is not part of this make", 404);
  const owner = snap.frame.makeId && snap.frame.makeId !== make.id ? makes.get(snap.frame.makeId) : null;
  if (owner && owner.canvasId === make.canvasId && (MULTI_FRAME_MAKE_TYPES as readonly string[]).includes(owner.makeType)) throw new MakeExportError(`that frame belongs to make ${owner.id}; export it through that make`, 409);
  const width = Math.round(snap.frame.width), height = Math.round(snap.frame.height), scale = input.scale ?? 1;
  const token = holdSnapshot(make.canvasId, frameId, snap);
  const result = await withHeld(token, () => (deps.render ?? renderPage)({ url: framePageUrl(origin, make.canvasId, frameId, input.t, token), width, height, format: input.format, scale, quality: input.format === "jpg" ? input.quality : undefined, javaScript: false, requireLoadedAssets: true }));
  if (result.bytes.byteLength === 0) throw new ExportLimitError("the export produced no bytes");
  const stamp = (deps.now?.() ?? new Date()).toISOString().replace(/[:.]/g, "-");
  const suffix = deps.journal ? deps.journal.id : crypto.randomUUID().slice(0, 8);
  const { abs, mediaPath } = makePath(make.id, `export-${stamp}-${scale}x-${suffix}.${input.format}`, storeScope);
  mkdirSync(dirname(abs), { recursive: true });
  deps.journal?.touch(abs);
  writeFileSync(abs, result.bytes);
  const provenance = frameProvenance(snap, make.madeFrom);
  const file = { kind: input.format, media: { root: "store" as const, path: mediaPath }, ...(input.format !== "pdf" ? { frameFingerprint } : {}), width: input.format === "pdf" ? width : width * scale, height: input.format === "pdf" ? height : height * scale, bytes: result.bytes.byteLength, ...(provenance ? { provenance } : {}) };
  let next = make, output: MakeOutput;
  try {
    if (deps.journal) output = deps.journal.addOutput(make.rev, file);
    else { readyForOutput(makes, make); next = makes.addOutput(make.id, file); output = next.outputs.at(-1)!; }
  } catch (e) {
    if (!deps.journal) try { rmSync(abs, { force: true }); } catch {}
    throw e;
  }
  if (make.makeType === "motion" && !deps.journal) {
    const cur = next.spec ?? {};
    next = makes.update(make.id, { spec: { ...cur, motion: { ...((cur.motion ?? {}) as Record<string, unknown>), poster: { path: mediaPath, fingerprint: motionFingerprint(snap.frame, snap.children) } } } });
  }
  if (frameId === make.frameId && snap.frame.makeId !== make.id) await (deps.link ?? linkFrameToMake)(make.canvasId, make.frameId, make.id).catch(() => undefined);
  return { make: next, output };
}
