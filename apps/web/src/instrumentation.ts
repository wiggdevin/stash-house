/** Google-mode restart maintenance is not part of a request, and never uses the old canvas peer. */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" ||
      process.env.NEXT_PHASE === "phase-production-build") return;
  const key=Symbol.for("stash.agent.startup");
  const g=globalThis as typeof globalThis & {[key]?:Promise<void>};
  await (g[key]??=(async()=>{
    const {getIdentityStore,requireCanvasPhase,endAbandonedAgentRuns,recoverJobsBeforeServing}=await import("@stash/data");
    const identity=getIdentityStore();
    requireCanvasPhase(identity);
    endAbandonedAgentRuns(identity);
    const {removeAbandonedRunCredentials}=await import("@/agent-server/run-credential");
    const google=process.env.STASH_AUTH_MODE==="google";
    if(google){removeAbandonedRunCredentials();recoverJobsBeforeServing(identity);}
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
  })());
}
