"use client";
import { getFrame } from "@stash/doc";
import { brandKitPlan, deriveBrandKit, type FontOption } from "@stash/maker/brand";
import { BrandKitSpecSchema, NodePlanListSchema, type BrandKitSpec, type FrameNode, type Pick } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { makeActionsApi } from "../make-actions-api";
import { applyPlan } from "./apply";
import { RouteFailure, brandKitRoute, ensureMake, loadFonts, loadSources, type MakeState } from "./data";
import { kitEdit, markKitEdited, markKitSaved } from "./kit-edits";
import { kitSpecFromFrame, withStoredKit } from "./read";

type SavedOutput = { kind: "design-md" | "tokens-css"; url: string; bytes: number };
const NOT_BUILT = "This kit's make was never built, so it does not record which items the kit came from. Rebuild from picks to save it.";
const keptNote = (kept: number) => (kept ? [`${kept} locked node${kept === 1 ? "" : "s"} kept as they are.`] : []);
const message = (e: unknown) =>
  e instanceof RouteFailure && e.status === 409 ? "The kit changed somewhere else. Build again to pick up the latest." : e instanceof Error ? e.message : "Something went wrong.";

export function layoutKit(doc: Y.Doc, frameId: string, spec: BrandKitSpec): number {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error("The frame is gone.");
  const { background, plan } = brandKitPlan(spec, frame);
  return applyPlan(doc, frameId, "brand.", background, NodePlanListSchema.parse(plan)).kept;
}

export function useBrandKit({ doc, canvasId, frame }: { doc: Y.Doc; canvasId: string; frame: FrameNode }) {
  const [spec, setSpec] = useState<BrandKitSpec | null>(() => kitSpecFromFrame(doc, frame));
  const [fonts, setFonts] = useState<FontOption[]>([]);
  const [busy, setBusy] = useState<null | "build" | "save">(null);
  const [notes, setNotes] = useState<string[]>([]), [error, setError] = useState<string | null>(null);
  const [make, setMake] = useState<MakeState | null>(frame.makeId ? { makeId: frame.makeId } : null);
  const [rev, setRev] = useState<number | undefined>(undefined), [saved, setSaved] = useState<SavedOutput[] | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null), pending = useRef<BrandKitSpec | null>(null);
  const opened = useRef<Promise<{ rev: number; stored: BrandKitSpec | null; unreadable: boolean; empty: boolean } | null> | null>(null);
  const rebuilt = useRef(false), unlaid = useRef(false), [openedOn] = useState(frame.makeId);

  useEffect(() => {
    let live = true;
    if (openedOn) {
      opened.current = makeActionsApi.get(openedOn).then((m) => {
        if (!m || m.makeType !== "brand-kit") return null;
        const stored = BrandKitSpecSchema.safeParse(m.spec);
        if (live && stored.success && !rebuilt.current) setSpec((cur) => (cur ? withStoredKit(cur, stored.data) : cur));
        return { rev: m.rev, stored: stored.success ? stored.data : null, unreadable: m.spec !== null && !stored.success, empty: m.spec === null };
      }, () => null);
    }
    loadFonts().then((f) => live && setFonts(f), () => live && setFonts([]));
    return () => { live = false; };
  }, [openedOn]);

  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const next = pending.current;
    pending.current = null;
    if (!next) return;
    try { setNotes(keptNote(layoutKit(doc, frame.id, next))); }
    catch (e) { setError(message(e)); }
  }, [doc, frame.id]);
  useEffect(() => flush, [flush]);

  const edit = useCallback((patch: Partial<BrandKitSpec>) => {
    markKitEdited(doc, frame.id);
    setSaved(null);
    setSpec((cur) => {
      if (!cur) return cur;
      const next = { ...cur, ...patch };
      pending.current = next;
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(flush, 220);
      return next;
    });
  }, [doc, frame.id, flush]);

  const build = useCallback(async (name: string, picks: readonly Pick[]) => {
    const editToken = kitEdit(doc, frame.id);
    setBusy("build"); setError(null); setSaved(null);
    try {
      const ids = [...new Set(picks.map((p) => p.itemId))];
      const componentIds = [...new Set(picks.filter((p) => p.role === "component").map((p) => p.itemId))];
      const m = make ?? (await ensureMake(doc, canvasId, frame, name));
      setMake(m);
      let next: BrandKitSpec, out: string[], nextRev: number | undefined;
      if (m.makeId) {
        const r = await brandKitRoute(m.makeId, { action: "derive", name, sourceItemIds: ids, componentItemIds: componentIds });
        unlaid.current = true; nextRev = r.rev; next = r.spec; out = r.notes;
      } else {
        const [loaded, fontList] = await Promise.all([loadSources(ids), fonts.length ? Promise.resolve(fonts) : loadFonts().catch(() => [])]);
        const d = deriveBrandKit({ name, sources: loaded.sources, fonts: fontList, componentIds: componentIds.filter((id) => !loaded.missing.includes(id)) });
        next = d.spec;
        out = [...(loaded.missing.length ? [`${loaded.missing.length} pick${loaded.missing.length === 1 ? " is" : "s are"} no longer in the library and were skipped.`] : []), ...d.notes];
      }
      pending.current = null;
      const kept = layoutKit(doc, frame.id, next);
      unlaid.current = false; rebuilt.current = true;
      if (nextRev !== undefined) setRev(nextRev);
      setSpec(next);
      if (m.makeId) markKitSaved(doc, frame.id, editToken);
      setNotes([...out, ...keptNote(kept)]);
    } catch (e) { setError(message(e)); }
    finally { setBusy(null); }
  }, [make, doc, canvasId, frame, fonts]);

  const save = useCallback(async () => {
    if (!spec || !make?.makeId) return;
    if (unlaid.current) return void setError("The last rebuild was stored on the make but could not be laid out on this frame, so saving now would mix the two kits. Rebuild from picks again once the frame can change.");
    const editToken = kitEdit(doc, frame.id);
    flush(); setBusy("save"); setError(null);
    try {
      let expectRev = rev, out = spec;
      if (expectRev === undefined) {
        if (!opened.current) throw new Error(NOT_BUILT);
        const was = await opened.current;
        if (!was) throw new Error("The saved kit could not be read when this panel opened, so this save could overwrite a newer one. Reopen the kit to pick up the latest.");
        if (was.unreadable) throw new Error("The saved kit is in a form this panel cannot read, so saving would overwrite it. Rebuild from picks to replace it.");
        if (was.empty) throw new Error(NOT_BUILT);
        expectRev = was.rev;
        if (was.stored && !rebuilt.current) out = withStoredKit(spec, was.stored);
      }
      const r = await brandKitRoute(make.makeId, { action: "write", spec: out, expectRev });
      setRev(r.rev); setSaved(r.outputs); markKitSaved(doc, frame.id, editToken);
    } catch (e) { setError(message(e)); }
    finally { setBusy(null); }
  }, [spec, make, rev, flush, doc, frame.id]);

  return { spec, fonts, busy, notes, error, make, saved, build, edit, save, flush, dismissError: () => setError(null) };
}
