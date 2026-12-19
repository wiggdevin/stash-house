import { LOOP_ROUNDS_MAX, LOOP_SEATS_MAX, LoopRequestSchema, type AgentModel, type AgentModelInfo, type LoopStatus } from "@stash/schema";
import { ArrowUpRight, ChevronLeft, Minus, Plus } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AgentHttpError, stopLoop, streamLoop, type LoopUpdate } from "../client";
import { TOOL_LABELS } from "../thread";
import { ModelLogo, ModelSelect } from "./ModelSelect";

type Run = { controller: AbortController; id?: string; stopping?: boolean };
type Seat = { model: AgentModel; round: number; activity: string; frames: string[] };
type Progress = { seats: Seat[]; status?: LoopStatus; notes?: string | null; error?: string };

function update(p: Progress, e: LoopUpdate): Progress {
  if (e.type === "loop_done") {
    const seats = e.status === "stopped"
      ? p.seats.map((seat) => seat.activity === "Failed" ? { ...seat, activity: "Stopped" } : seat)
      : p.seats;
    return { ...p, seats, status: e.status, notes: e.notesCardId };
  }
  if (e.type === "round_done") return e.notesCardId ? { ...p, notes: e.notesCardId } : p;
  if (e.type === "loop_start") return p;
  if (e.type === "error" && !e.seat) return { ...p, error: e.message };
  let activity: string;
  switch (e.type) {
    case "seat_start":
      activity = "Working";
      break;
    case "tool_call":
      activity = TOOL_LABELS[e.name];
      break;
    case "tool_result":
      activity = e.summary || TOOL_LABELS[e.name];
      break;
    case "error":
      activity = e.message;
      break;
    case "done":
      activity = "Waiting for the other seats";
      break;
    case "seat_done":
      activity = e.ok ? "Done" : "Failed";
      break;
  }
  return {
    ...p,
    seats: p.seats.map((s, i) =>
      i + 1 !== e.seat
        ? s
        : {
            ...s,
            round: e.round ?? s.round,
            activity,
            frames: e.type === "seat_done" ? e.frameIds : s.frames,
          },
    ),
  };
}

export function useDesignLoop(canvasId: string | undefined, models: AgentModelInfo[]) {
  const [open, setOpen] = useState(false);
  const [picks, setPicks] = useState<AgentModel[]>(["claude-opus-5-5", "gpt-6.3-astra"]);
  const [rounds, setRounds] = useState(2);
  const [progress, setProgress] = useState<Progress>({ seats: [] });
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState(false);
  const current = useRef<Run | null>(null);
  useEffect(
    () => () => {
      current.current?.controller.abort();
      current.current = null;
    },
    [canvasId],
  );

  const stop = useCallback(() => {
    const run = current.current;
    if (!run || run.stopping) return;
    run.stopping = true;
    setStopping(true);
    setStopError(false);
    if (!run.id) return run.controller.abort();
    void stopLoop(run.id).catch(() => {
      if (current.current !== run) return;
      run.stopping = false;
      setStopping(false);
      setStopError(true);
    });
  }, []);
  const available = models.filter((m) => m.available);
  const valid = picks.every((id) => available.some((m) => m.id === id)) && new Set(picks).size === picks.length;
  async function start(brief: string, clear: () => void) {
    const request = LoopRequestSchema.safeParse({ canvasId, seats: picks.map((model) => ({ model })), rounds, brief });
    if (current.current || !valid || !request.success || picks.length > LOOP_SEATS_MAX) return;
    const controller = new AbortController();
    const run: Run = { controller };
    let started = false;
    current.current = run;
    setBusy(true);
    setProgress({ seats: picks.map((model) => ({ model, round: 1, activity: "Starting", frames: [] })) });
    try {
      for await (const e of streamLoop(request.data, controller.signal, (id) => {
        run.id = id;
      })) {
        if (current.current !== run) return;
        if (e.type === "loop_start") {
          started = true;
          run.id = e.loopId;
          clear();
        }
        setProgress((p) => update(p, e));
        if (e.type === "loop_done") return;
      }
      if (current.current === run) {
        setProgress((p) =>
          started
            ? { ...p, error: "The loop stream ended early." }
            : { seats: [], error: controller.signal.aborted ? "Stopped" : (p.error ?? "The loop could not start.") },
        );
      }
    } catch (error) {
      const message = controller.signal.aborted ? "Stopped" : error instanceof AgentHttpError ? error.message : "The loop connection was lost.";
      controller.abort();
      if (current.current === run) setProgress((p) => ({ ...(started ? p : { seats: [] }), error: message }));
    } finally {
      if (current.current === run) {
        current.current = null;
        setBusy(false);
        setStopping(false);
        setStopError(false);
      }
    }
  }
  const round = Math.max(1, ...progress.seats.map((s) => s.round));
  const label = progress.status ? { complete: "Complete", partial: "Partial", stopped: "Stopped" }[progress.status] : busy ? "Running" : "Loop failed";
  const outcome: "stopped" | "done" | "error" = progress.status === "stopped" ? "stopped" : progress.status ? "done" : "error";
  return {
    open: !!canvasId && open,
    setOpen,
    models,
    available,
    picks,
    setPicks,
    rounds,
    setRounds,
    progress,
    busy,
    stopping,
    stopError,
    valid,
    start,
    stop,
    label: stopping ? "Stopping…" : label,
    counter: `Round ${round} of ${rounds}`,
    outcome,
    reset: () => setProgress({ seats: [] }),
  } as const;
}

const control =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1 rounded-lg px-2 text-xs text-gray-300 hover:bg-white/[.06] hover:text-white focus-visible:outline-2 focus-visible:outline-gray-300 disabled:opacity-50 max-sm:h-11 max-sm:min-w-11 pointer-coarse:h-11 pointer-coarse:min-w-11";

export function DesignLoop({
  loop,
  jump,
  focusComposer,
}: {
  loop: ReturnType<typeof useDesignLoop>;
  jump: (id: string) => boolean;
  focusComposer: () => void;
}) {
  const roundsId = useId();
  const [missing, setMissing] = useState<string | null>(null);
  function visit(id: string) {
    setMissing(jump(id) ? null : id === loop.progress.notes ? "That notes card was removed" : "That site was removed");
  }
  const { picks, models, progress, busy, setPicks } = loop;
  const modelLabel = (id: AgentModel) => models.find((m) => m.id === id)?.label ?? id;
  const next = loop.available.find((m) => !picks.includes(m.id));
  // Adding the final seat or removing a seat can unmount the focused button.
  const lastSeat = useRef<HTMLSelectElement>(null);
  const addSeat = useRef<HTMLButtonElement>(null);
  const previousCount = useRef(picks.length);
  useEffect(() => {
    if (picks.length > previousCount.current) lastSeat.current?.focus();
    if (picks.length < previousCount.current) addSeat.current?.focus();
    previousCount.current = picks.length;
  }, [picks.length]);
  return (
    <section aria-label="Design loop" className="flex shrink-0 flex-col gap-1.5 text-xs">
      <div className={progress.seats.length ? "flex flex-wrap items-center gap-x-2" : "grid grid-cols-[1fr_auto_1fr] items-center"}>
        {!busy && (
          <button
            type="button"
            className={control + " justify-self-start"}
            data-testid="agent-loop-chat"
            onClick={() => {
              loop.setOpen(false);
              focusComposer();
            }}
          >
            <ChevronLeft className="size-4" aria-hidden />
            Chat
          </button>
        )}
        <h2 className="flex-1 whitespace-nowrap px-1 text-center text-sm font-semibold text-white">Design loop</h2>
        {progress.seats.length ? (
          <span role="status" className="pr-2 text-xs text-gray-300">
            {loop.label} · {loop.counter}
          </span>
        ) : picks.length < LOOP_SEATS_MAX && (
          <button
            type="button"
            ref={addSeat}
            data-testid="agent-loop-add"
            className={control + " justify-self-end"}
            disabled={!next}
            onClick={() => next && setPicks([...picks, next.id])}
          >
            <Plus className="size-4" aria-hidden />
            Add seat
          </button>
        )}
      </div>
      {missing && (
        <p role="alert" className="px-2 text-amber-200">
          {missing}
        </p>
      )}
      {loop.stopError && (
        <p role="alert" className="px-2 text-amber-200">
          Could not stop the loop. Try again.
        </p>
      )}
      {progress.error && (
        <p role="alert" className="px-2 text-amber-200">
          {progress.error}
        </p>
      )}
      {progress.seats.length ? (
        <>
          <div>
            {progress.seats.map((s, i) => (
              <div key={i} className="flex items-center gap-2 border-t border-gray-800 px-2 py-2">
                <ModelLogo id={s.model} label={modelLabel(s.model)} />
                <div className="min-w-0 flex-1">
                  <p>{modelLabel(s.model)}</p>
                  <p className="truncate text-xs text-gray-400" title={s.activity}>
                    Round {s.round} · {s.activity}
                  </p>
                </div>
                <div className="flex max-w-1/2 flex-wrap justify-end">
                  {s.frames.map((id, j) => (
                    <button
                      key={id}
                      type="button"
                      className={control}
                      data-testid={`agent-loop-site-${i + 1}-${j + 1}`}
                      onClick={() => visit(id)}
                      aria-label={`Seat ${i + 1} site ${j + 1}`}
                    >
                      Site{s.frames.length > 1 ? ` ${j + 1}` : ""}
                      <ArrowUpRight className="size-3.5" />
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
          {(!busy || progress.notes) && (
            <div className="flex border-t border-gray-800 pt-1">
              {!busy && (
                <button
                  type="button"
                  className={control}
                  data-testid="agent-loop-new"
                  onClick={() => {
                    setMissing(null);
                    loop.reset();
                    focusComposer();
                  }}
                >
                  New loop
                </button>
              )}
              {progress.notes && (
                <button type="button" className={control + " ml-auto"} data-testid="agent-loop-notes" onClick={() => visit(progress.notes!)}>
                  Notes card
                  <ArrowUpRight className="size-3.5" />
                </button>
              )}
            </div>
          )}
        </>
      ) : (
        <>
          <div className="divide-y divide-white/[.06] rounded-xl bg-gray-900 px-1 ring-1 ring-white/[.06]">
            {picks.map((pick, i) => (
              <div key={i} className="flex items-center gap-1 py-1">
                <span className="w-14 shrink-0 pl-2 text-gray-400 tabular-nums">Seat {i + 1}</span>
                <ModelSelect
                  ref={i === picks.length - 1 ? lastSeat : undefined}
                  className="flex-1"
                  aria-label={`Seat ${i + 1}`}
                  data-testid={`agent-loop-seat-${i + 1}`}
                  value={loop.available.some((m) => m.id === pick) ? pick : ""}
                  onChange={(e) => setPicks(picks.map((id, j) => (i === j ? (e.target.value as AgentModel) : id)))}
                  models={models.map((m) => ({
                    ...m,
                    disabled: !m.available || (pick !== m.id && picks.includes(m.id)),
                    suffix: !m.available ? " (unavailable)" : undefined,
                  }))}
                />
                {picks.length > 2 && (
                  <button
                    type="button"
                    data-testid={`agent-loop-remove-${i + 1}`}
                    className={control}
                    aria-label={`Remove seat ${i + 1}`}
                    onClick={() => setPicks(picks.filter((_, j) => i !== j))}
                  >
                    <Minus className="size-4" aria-hidden />
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1">
            <div role="radiogroup" aria-label="Rounds" data-testid="agent-loop-rounds" className="flex items-center gap-2">
              <span className="pl-1 text-gray-300">Rounds</span>
              <div className="flex rounded-lg bg-gray-900 p-0.5 ring-1 ring-white/[.06]">
                {Array.from({ length: LOOP_ROUNDS_MAX }, (_, i) => i + 1).map((round) => (
                  <label key={round} className="relative grid size-8 cursor-pointer place-items-center rounded-md text-gray-400 tabular-nums hover:text-white has-checked:bg-gray-700 has-checked:text-white has-focus-visible:ring-2 has-focus-visible:ring-gray-300 max-sm:size-11 pointer-coarse:size-11">
                    <input
                      className="absolute inset-0 size-full cursor-pointer opacity-0"
                      type="radio"
                      name={roundsId}
                      value={round}
                      checked={loop.rounds === round}
                      onChange={() => loop.setRounds(round)}
                    />
                    {round}
                  </label>
                ))}
              </div>
            </div>
            <p className="min-w-36 flex-1 text-[12px] leading-4 text-gray-400">
              {loop.rounds === 1 ? "Each model builds one site." : "Each model builds a site and reviews the others between rounds."}
            </p>
          </div>
        </>
      )}
    </section>
  );
}
