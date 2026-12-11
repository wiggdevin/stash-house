"use client";
/**
 * Brand-kit panel state. Build derives a kit from the picks (on the server when the frame has a make, which also
 * stores spec and madeFrom; in the browser otherwise) and lays it out on the frame in one undo step. Edits change
 * the spec and re-lay out after a short pause, so a colour drag is one step, not fifty. Save writes DESIGN.md and
 * tokens.css to the make (expectRev guards a stale edit).
 */
import { getFrame } from "@stash/doc";
import { brandKitPlan, deriveBrandKit, type FontOption } from "@stash/maker/brand";
import { NodePlanListSchema, type BrandKitSpec, type FrameNode, type Pick } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { applyPlan } from "./apply";
import { RouteFailure, brandKitRoute, ensureMake, loadFonts, loadSources, type MakeState } from "./data";
import { kitEdit, markKitEdited, markKitSaved } from "./kit-edits";
import { kitSpecFromFrame } from "./read";

const RELAYOUT_MS = 220;
export type SavedOutput = { kind: "design-md" | "tokens-css"; url: string; bytes: number };

export function layoutKit(doc: Y.Doc, frameId: string, spec: BrandKitSpec): number {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error("The frame is gone.");
  const { background, plan } = brandKitPlan(spec, frame);
  return applyPlan(doc, frameId, "brand.", background, NodePlanListSchema.parse(plan)).kept;
}

const message = (e: unknown) => (e instanceof RouteFailure && e.status === 409 ? "The kit changed somewhere else. Build again to pick up the latest." : e instanceof Error ? e.message : "Something went wrong.");

export function useBrandKit({ doc, canvasId, frame }: { doc: Y.Doc; canvasId: string; frame: FrameNode }) {
  const [spec, setSpec] = useState<BrandKitSpec | null>(() => kitSpecFromFrame(doc, frame));
  const [fonts, setFonts] = useState<FontOption[]>([]);
  const [busy, setBusy] = useState<null | "build" | "save">(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [make, setMake] = useState<MakeState | null>(frame.makeId ? { makeId: frame.makeId } : null);
  const [rev, setRev] = useState<number | undefined>(undefined);
  const [saved, setSaved] = useState<SavedOutput[] | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<BrandKitSpec | null>(null);

  useEffect(() => {
    let live = true;
    loadFonts()
      .then((f) => live && setFonts(f))
      .catch(() => live && setFonts([]));
    return () => {
      live = false;
    };
  }, []);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    try {
      const kept = layoutKit(doc, frame.id, next);
      setNotes(kept ? [`${kept} locked node${kept === 1 ? "" : "s"} kept as they are.`] : []);
    } catch (e) {
      setError(message(e));
    }
  }, [doc, frame.id]);
  useEffect(() => flush, [flush]);

  /** Change the kit; the frame follows after a short pause (one undo step per pause). */
  const edit = useCallback(
    (patch: Partial<BrandKitSpec>) => {
      markKitEdited(doc, frame.id);
      setSaved(null);
      setSpec((cur) => {
        if (!cur) return cur;
        const next = { ...cur, ...patch };
        pending.current = next;
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(flush, RELAYOUT_MS);
        return next;
      });
    },
    [doc, frame.id, flush],
  );

  const build = useCallback(
    async (name: string, picks: readonly Pick[]) => {
      const edit = kitEdit(doc, frame.id);
      setBusy("build");
      setError(null);
      setSaved(null);
      try {
        const ids = [...new Set(picks.map((p) => p.itemId))];
        const componentIds = [...new Set(picks.filter((p) => p.role === "component").map((p) => p.itemId))];
        const m = make ?? (await ensureMake(doc, canvasId, frame, name));
        setMake(m);
        let next: BrandKitSpec;
        let out: string[];
        if (m.makeId) {
          const r = await brandKitRoute(m.makeId, { action: "derive", name, sourceItemIds: ids, componentItemIds: componentIds });
          setRev(r.rev);
          next = r.spec;
          out = r.notes;
        } else {
          const [loaded, fontList] = await Promise.all([loadSources(ids), fonts.length ? Promise.resolve(fonts) : loadFonts().catch(() => [])]);
          const d = deriveBrandKit({ name, sources: loaded.sources, fonts: fontList, componentIds: componentIds.filter((id) => !loaded.missing.includes(id)) });
          next = d.spec;
          out = [...(loaded.missing.length ? [`${loaded.missing.length} pick${loaded.missing.length === 1 ? " is" : "s are"} no longer in the library and were skipped.`] : []), ...d.notes];
        }
        pending.current = null;
        const kept = layoutKit(doc, frame.id, next);
        setSpec(next);
        if (m.makeId) markKitSaved(doc, frame.id, edit);
        setNotes([...out, ...(kept ? [`${kept} locked node${kept === 1 ? "" : "s"} kept as they are.`] : [])]);
      } catch (e) {
        setError(message(e));
      } finally {
        setBusy(null);
      }
    },
    [make, doc, canvasId, frame, fonts],
  );

  const save = useCallback(async () => {
    if (!spec || !make?.makeId) return;
    const edit = kitEdit(doc, frame.id);
    flush();
    setBusy("save");
    setError(null);
    try {
      const r = await brandKitRoute(make.makeId, { action: "write", spec, ...(rev === undefined ? {} : { expectRev: rev }) });
      setRev(r.rev);
      setSaved(r.outputs);
      markKitSaved(doc, frame.id, edit);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(null);
    }
  }, [spec, make, rev, flush, doc, frame.id]);

  return { spec, fonts, busy, notes, error, make, saved, build, edit, save, flush, dismissError: () => setError(null) };
}
