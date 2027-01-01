/** Restart maintenance: Google never follows providers; open mode resumes accepted generation jobs. Both fail dead renders. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" ||
      process.env.NEXT_PHASE === "phase-production-build") return;
  const key=Symbol.for("stash.agent.startup");
  const g=globalThis as typeof globalThis & {[key]?:Promise<void>};
  await (g[key]??=(async()=>{
    const {getIdentityStore,requireCanvasPhase,endAbandonedAgentRuns,recoverJobsBeforeServing,recoverOutstandingRenders,ensurePersonalOwner,setPendingAgentChanges}=await import("@stash/data");
    // No upload may go until agent run recovery has put in its reader of the changes runs still hold: a run journal or
    // a commit mark may name it. A source that throws keeps every upload (the sweep skips, deleteUploads removes none).
    // ensureRunsRecovered replaces it first thing, here or, if recovery cannot load now, at a later chat.
    setPendingAgentChanges(()=>{throw new Error("agent run recovery has not registered its reader yet");});
    const identity=getIdentityStore();
    requireCanvasPhase(identity);
    endAbandonedAgentRuns(identity);
    const {removeAbandonedRunCredentials}=await import("@/agent-server/run-credential");
    const google=process.env.STASH_AUTH_MODE==="google";
    if(google){removeAbandonedRunCredentials();recoverJobsBeforeServing(identity);}
    else if(process.env.STASH_AUTH_MODE==="open"){
      // Only the web process writes render rows, and a fresh one runs no render, so with one web process per database
      // (the rule Google startup and sweepStaleJobs already rely on) every queued or running row is dead. Failing them
      // here keeps a later live switch from counting them as open jobs.
      try { recoverOutstandingRenders(identity); }
      catch(e) { console.warn("[render] startup recovery deferred:", e instanceof Error ? e.name : "error"); }
      try {
        const {recoverOpenJobs}=await import("@/agent-server/jobs");
        recoverOpenJobs(ensurePersonalOwner(identity));
      } catch(e) {
        console.warn("[generate] startup recovery deferred:", e instanceof Error ? e.name : "error");
      }
      // After the jobs above: a restyle set follows the ones it had sent and pauses the rows it had not.
      try {
        const {recoverRestyles}=await import("@/restyle/server/service");
        recoverRestyles(ensurePersonalOwner(identity));
      } catch(e) {
        console.warn("[restyle] startup recovery deferred:", e instanceof Error ? e.name : "error");
      }
    }
    // Agent runs a stopped server left mid-way get their receipts and replies, and the upload sweep learns which
    // uploads their changes still name, before anything is served. It never throws; a pass that cannot finish is run
    // again by a later chat. If the module cannot load, the hold above stays and every upload is kept until it can.
    try {
      const {ensureRunsRecovered}=await import("@/agent-server/recovery");
      ensureRunsRecovered();
    } catch(e) {
      console.warn("[agent] run recovery deferred:", e instanceof Error ? e.name : "error");
    }
    const {stopAgentRunsForExit}=await import("@/agent-server/state");
    let stopping=false;
    const shutdown=()=>{
      if(stopping)return;
      stopping=true;
      stopAgentRunsForExit();
      try{endAbandonedAgentRuns(identity);}catch{/* Startup invalidation is the crash recovery barrier. */}
      if(google)try{removeAbandonedRunCredentials();}catch{/* Retry on startup. */}
    };
    process.once("exit",shutdown);
    // Next waits for pending requests before it calls process.exit. Stop runs before that drain,
    // without replacing Next's graceful shutdown handler.
    for(const signal of ["SIGINT","SIGTERM"] as const){
      process.prependOnceListener(signal,()=>{
        shutdown();
        if(process.listenerCount(signal)===0)process.exit(signal==="SIGINT"?130:143);
      });
    }
    // Query and attachment images are short-lived: whatever the last process left behind goes before anything is served.
    try{(await import("@/ephemeral/media")).sweepEphemeral();}
    catch(e){console.warn("[ephemeral] startup sweep deferred:", e instanceof Error ? e.name : "error");}
    // Insights: background image analysis, off unless STASH_INSIGHTS=1. Started after recovery, never awaited by
    // serving; on a stop signal it aborts the item in hand and gives its lease back.
    try{
      const insights=await import("@/insights-server/worker");
      if(insights.startInsightsWorker())
        for(const signal of ["SIGINT","SIGTERM"] as const)process.prependOnceListener(signal,()=>{void insights.stopInsightsWorker();});
    }catch(e){console.warn("[insights] worker not started:", e instanceof Error ? e.name : "error");}
  })());
}
