"use client";
/**
 * Brand-kit panel state. Build derives a kit from the picks (on the server when the frame has a make, which also
 * stores spec and madeFrom; in the browser otherwise) and lays it out on the frame in one undo step. Edits change
 * the spec and re-lay out after a short pause, so a colour drag is one step, not fifty. Save writes DESIGN.md and
 * tokens.css to the make (expectRev guards a stale edit). A panel opened on a frame with a make reads the make once:
 * its rev is the first save's expectRev, and its spec fills in what the frame does not draw (audit 2026-12-15).
 */
import { getFrame } from "@stash/doc";
import { brandKitPlan, deriveBrandKit, type FontOption } from "@stash/maker/brand";
import { BrandKitSpecSchema, NodePlanListSchema, type BrandKitSpec, type FrameNode, type Pick } from "@stash/schema";
import { useCallback, useEffect, useRef, useState } from "react";
import type * as Y from "yjs";
import { applyPlan } from "./apply";
import { RouteFailure, brandKitRoute, ensureMake, loadFonts, loadSources, type MakeState } from "./data";
import { kitEdit, markKitEdited, markKitSaved } from "./kit-edits";
import { makeActionsApi } from "../make-actions-api";
import { kitSpecFromFrame, withStoredKit } from "./read";

const RELAYOUT_MS = 220;
export type SavedOutput = { kind: "design-md" | "tokens-css"; url: string; bytes: number };

export function layoutKit(doc: Y.Doc, frameId: string, spec: BrandKitSpec): number {
  const frame = getFrame(doc, frameId);
  if (!frame) throw new Error("The frame is gone.");
  const { background, plan } = brandKitPlan(spec, frame);
  return applyPlan(doc, frameId, "brand.", background, NodePlanListSchema.parse(plan)).kept;
}

const NOT_BUILT = "This kit's make was never built, so it does not record which items the kit came from. Rebuild from picks to save it.";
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
  // The make the panel opened on (null when it could not be read): its rev until a build or save sets `rev`.
  // `unreadable`: the make holds a spec this panel cannot parse (an older shape), which a save must not overwrite.
  // `empty`: the make was never built (spec null), so it records no sources either.
  const opened = useRef<Promise<{ rev: number; stored: BrandKitSpec | null; unreadable: boolean; empty: boolean } | null> | null>(null);
  const rebuilt = useRef(false);
  // A Rebuild stored a new kit on the make but could not lay it out: the frame still shows the old kit, so a save would
  // write it against the new rev (review round 2). Cleared by a Rebuild that lays out.
  const unlaid = useRef(false);
  const [openedOn] = useState(frame.makeId);

  const live = useRef(true);
  const readOpened = useCallback((makeId: string) => {
    opened.current = makeActionsApi.get(makeId).then(
      (m) => {
        if (!m || m.makeType !== "brand-kit") return null;
        const stored = BrandKitSpecSchema.safeParse(m.spec);
        if (live.current && stored.success && !rebuilt.current) setSpec((cur) => (cur ? withStoredKit(cur, stored.data) : cur));
        return { rev: m.rev, stored: stored.success ? stored.data : null, unreadable: m.spec !== null && !stored.success, empty: m.spec === null };
      },
      () => null,
    );
    return opened.current;
  }, []);
  useEffect(() => {
    live.current = true;
    if (openedOn) void readOpened(openedOn);
    return () => {
      live.current = false;
    };
  }, [openedOn, readOpened]);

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
        let nextRev: number | undefined;
        if (m.makeId) {
          const r = await brandKitRoute(m.makeId, { action: "derive", name, sourceItemIds: ids, componentItemIds: componentIds });
          unlaid.current = true;
          nextRev = r.rev;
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
        // The new rev and spec are taken only once the frame shows them.
        unlaid.current = false;
        rebuilt.current = true;
        if (nextRev !== undefined) setRev(nextRev);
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
    // A frame with no make (a duplicated kit) saves only after Rebuild from picks: the frame does not say which items
    // the kit came from, and a make with no sources would count as owned and commercial (review round 1, BLOCK 1).
    if (!spec || !make?.makeId) return;
    if (unlaid.current) return void setError("The last rebuild was stored on the make but could not be laid out on this frame, so saving now would mix the two kits. Rebuild from picks again once the frame can change.");
    const edit = kitEdit(doc, frame.id);
    flush();
    setBusy("save");
    setError(null);
    try {
      let expectRev = rev;
      let out = spec;
      if (expectRev === undefined) {
        // The rev is the one this panel edited from. A read that failed on open is not retried here: a newer kit read
        // now would carry someone else's changes that this frame does not show (review round 1, BLOCK 2).
        // A make this panel linked but never built (its derive failed) has no sources either.
        if (!opened.current) throw new Error(NOT_BUILT);
        const was = await opened.current;
        if (!was) throw new Error("The saved kit could not be read when this panel opened, so this save could overwrite a newer one. Reopen the kit to pick up the latest.");
        if (was.unreadable) throw new Error("The saved kit is in a form this panel cannot read, so saving would overwrite it. Rebuild from picks to replace it.");
        if (was.empty) throw new Error(NOT_BUILT);
        expectRev = was.rev;
        // A save before the read landed still keeps what the frame does not draw.
        if (was.stored && !rebuilt.current) out = withStoredKit(spec, was.stored);
      }
      const r = await brandKitRoute(make.makeId, { action: "write", spec: out, expectRev });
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
