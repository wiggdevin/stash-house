import { headers } from "next/headers";
import { forbidden } from "next/navigation";
import { pageStoreScope } from "@/lib/auth/page-context";
import { localLogHost, telemetry } from "@/agent-server/telemetry";

export const dynamic = "force-dynamic";
// One formatter for every row: Date#toLocaleString with options builds a new Intl.DateTimeFormat per call,
// which cost about 11 ms per render of 1000 rows. Same output; an invalid date still reads "Invalid Date".
const stamp = new Intl.DateTimeFormat("en-US", { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" });
const time = (at: string) => { const d = new Date(at); return Number.isNaN(d.getTime()) ? "Invalid Date" : stamp.format(d); };

export default async function AgentLog() {
  const host = (await headers()).get("host");
  if (!localLogHost(host)) forbidden();
  const owner = await pageStoreScope("owner");
  const rows = telemetry(owner.workspaceId).list({limit:1000});
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.feature) continue;
    const group = groups.get(row.feature) ?? [];
    group.push(row);
    groups.set(row.feature,group);
  }
  const automatic = rows.filter(r=>r.friction || (r.kind==="run" && r.unreported));
  return <main className="mx-auto max-w-5xl px-5 py-8 text-sm text-foreground sm:px-page sm:py-16 [overflow-wrap:anywhere]">
    <header className="mb-8 flex items-center justify-between">
      <h1 className="text-3xl font-semibold tracking-tight text-white">Agent log</h1>
      <span className="rounded-full bg-gray-900 px-4 py-2 text-xs text-muted-foreground">Local only</span>
    </header>
    <div className="grid items-start gap-8 md:grid-cols-[3fr_2fr]">
      <section>
        <h2 className="mb-3 text-lg font-medium text-white">Reports by feature</h2>
        {!groups.size && <p>No reports yet.</p>}
        {[...groups].map(([feature,group])=><article key={feature} className="mb-4 rounded-2xl border border-white/6 bg-gray-950 p-5">
          <h3 className="flex items-center gap-3 text-base font-medium text-white">{feature}
            <span className="rounded-full bg-gray-800 px-2 py-0.5 text-xs">{group.length}</span></h3>
          {group.map(r=><div key={r.id} className="mt-3 border-t border-white/6 pt-3">
            <p className="mb-2 text-xs text-muted-foreground">{r.kind} · {r.door} · {r.model==="unknown"?r.driver:r.model} · {time(r.at)}{r.severity && " · "+r.severity}</p>
            <p>{r.what}</p>
            <p className="mt-3"><strong className="mr-2 font-medium text-white">Idea</strong>{r.idea}</p>
          </div>)}
        </article>)}
      </section>
      <section>
        <h2 className="mb-3 text-lg font-medium text-white">Automatic friction</h2>
        {!automatic.length && <p>No failures recorded.</p>}
        {automatic.map(r=><div key={r.id} className="mb-4 border-b border-white/6 pb-4">
          <p className="mb-1 font-medium text-white">{r.tool ?? "Unreported run"}</p>
          <p>{r.error ?? r.reason ?? r.state}</p>
          <p className="mt-2 text-xs text-muted-foreground">{r.door} · {r.model} · {time(r.at)}</p>
        </div>)}
        <h2 className="mb-3 mt-8 text-lg font-medium text-white">Activity</h2>
        {rows.filter(r=>!r.feature).map(r=><details key={r.id} className="border-t border-white/6 py-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer text-sm text-foreground">{r.door} · {r.kind==="limit"?r.error:r.tool??r.driver} · {r.tool?(r.ok?"ok":"error"):r.state}</summary>
          <p className="mt-2">{r.runId} · {r.scope} · {r.model}</p>
          <p>{time(r.at)} {r.durationMs!==null ? "· "+r.durationMs+" ms" : r.reason}</p>
        </details>)}
        <p className="mt-4 text-xs text-muted-foreground">Showing the latest {rows.length} records</p>
      </section>
    </div>
  </main>;
}
