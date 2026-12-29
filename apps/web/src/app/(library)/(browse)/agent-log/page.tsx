import { headers } from "next/headers";
import { forbidden } from "next/navigation";
import { pageStoreScope } from "@/lib/auth/page-context";
import { Badge, SectionHeader, Surface } from "@/ui";
import { localLogHost, telemetry } from "@/agent-server/telemetry";

export const dynamic = "force-dynamic";
// One formatter for every row: Date#toLocaleString with options builds a new Intl.DateTimeFormat per call,
// which cost about 11 ms per render of 1000 rows. Same output; an invalid date still reads "Invalid Date".
const stamp = new Intl.DateTimeFormat("en-US", { month:"short", day:"numeric", hour:"numeric", minute:"2-digit" });
const time = (at: string) => { const d = new Date(at); return Number.isNaN(d.getTime()) ? "Invalid Date" : stamp.format(d); };
// a failed call's machine code and HTTP status; rows from before codes have neither
const why = (r: { code: string | null; status: number | null }) => [r.code, r.status && `HTTP ${r.status}`].filter(Boolean).join(" · ");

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
  return <div className="mx-auto max-w-5xl pt-7 text-sm text-foreground [overflow-wrap:anywhere]">
    <header className="mb-8 flex items-center justify-between">
      <h1 className="text-base font-medium text-white">Agent log</h1>
      <Badge>Local only</Badge>
    </header>
    <div className="grid items-start gap-8 md:grid-cols-[3fr_2fr]">
      <section className="min-w-0 space-y-3">
        <SectionHeader>Reports by feature</SectionHeader>
        {!groups.size && <p className="text-muted-foreground">No reports yet.</p>}
        {[...groups].map(([feature,group])=><Surface role="article" key={feature}>
          <h3 className="flex items-center gap-3 text-sm font-medium text-white">{feature}
            <Badge>{group.length}</Badge></h3>
          {group.map(r=><div key={r.id} className="mt-3 border-t border-white/6 pt-3">
            <p className="mb-2 text-xs text-muted-foreground">{r.kind} · {r.door} · {r.model==="unknown"?r.driver:r.model} · {time(r.at)}{r.severity && " · "+r.severity}</p>
            <p>{r.what}</p>
            <p className="mt-3"><strong className="mr-2 font-medium text-white">Idea</strong>{r.idea}</p>
          </div>)}
        </Surface>)}
      </section>
      <section className="min-w-0">
        <SectionHeader>Automatic friction</SectionHeader>
        {!automatic.length && <p className="mt-3 text-muted-foreground">No failures recorded.</p>}
        {automatic.map(r=><div key={r.id} className="border-b border-white/6 py-3">
          <p className="mb-1 font-medium text-white">{r.tool ?? "Unreported run"}</p>
          <p>{r.error ?? r.reason ?? r.state}</p>
          {r.code && <p className="mt-1 font-mono text-xs text-muted-foreground">{why(r)}</p>}
          <p className="mt-2 text-xs text-muted-foreground">{r.door} · {r.model} · {time(r.at)}</p>
        </div>)}
        <div className="mt-8 mb-3"><SectionHeader>Activity</SectionHeader></div>
        {rows.filter(r=>!r.feature).map(r=><details key={r.id} className="border-t border-white/6 py-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer text-sm text-foreground">{r.door} · {r.kind==="limit"?r.error:r.tool??r.driver} · {r.tool?(r.ok?"ok":why(r)||"error"):r.state}</summary>
          {r.ok===false && <p className="mt-2 text-foreground">{r.error}</p>}
          <p className="mt-2">{r.runId} · {r.scope} · {r.model}</p>
          <p>{time(r.at)} {r.durationMs!==null ? "· "+r.durationMs+" ms" : r.reason}</p>
        </details>)}
        <p className="mt-4 text-xs text-muted-foreground">Showing the latest {rows.length} records</p>
      </section>
    </div>
  </div>;
}
