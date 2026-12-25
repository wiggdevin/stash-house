import { Check, ChevronDown, Plus } from "lucide-react";
import { Button, Field } from "@/ui";
import type { Model, Role } from "./client";

const deepSeek = (m: Model) => /deep[\s_-]*seek/i.test([m.id, m.provider, m.label].join(" "));
export const eligible = (m: Model, role: Role) => m.roles.includes(role) && !(role === "auditor" && deepSeek(m));
export const defaultMaker = (models: Model[]) => models.find(m => m.available && eligible(m, "maker"));

function ModelPicker({ models, maker, auditor, role, compact, change }: {
  models: Model[]; maker?: Model; auditor?: Model; role: Role; compact?: boolean; change(id: string): void;
}) {
  const selected = role === "maker" ? maker : auditor;
  return <div className="relative min-w-0">
    <Field as="select" label={role === "maker" ? "Maker" : "Auditor"} value={selected?.id ?? ""}
      className={`min-h-11 w-full cursor-pointer appearance-none bg-page ${compact ? "truncate pl-2 pr-7 text-sm" : "pr-8"}`}
      onChange={e => change(e.target.value)}>
      {role === "auditor" ? <option value="">{compact ? "Off" : "No auditor"}</option> : !maker && <option value="">Choose a maker</option>}
      {models.filter(m => eligible(m, role)).map(m => {
        const reason = role === "auditor" && m.id === maker?.id ? "Can’t check its own work" :
          !m.available ? m.reason || "Unavailable" : "";
        return <option key={m.id} value={m.id} disabled={!!reason}>{m.label}{reason && ` · ${reason}`}</option>;
      })}
    </Field>
    <ChevronDown className="pointer-events-none absolute bottom-3 right-3 size-4" aria-hidden />
  </div>;
}

type LineupProps = {
  compact?: boolean;
  models: Model[]; maker?: Model; auditor?: Model; fixRounds: number;
  change(role: Role, id: string): void; setRounds(rounds: number): void;
};

export function Lineup({ models, maker, auditor, change, fixRounds, setRounds, compact }: LineupProps) {
  return <div className={compact ? "contents" : "grid grid-cols-1 gap-stack py-stack sm:max-lg:grid-cols-2"}>
    <ModelPicker compact={compact} role="maker" models={models} maker={maker} change={id => change("maker", id)} />
    <ModelPicker compact={compact} role="auditor" models={models} maker={maker} auditor={auditor} change={id => change("auditor", id)} />
    {auditor && <Button size="lg" variant="quiet" className="col-span-full justify-self-start px-3 text-sm" icon={fixRounds === 2 ? Check : Plus}
      pressed={fixRounds === 2} onClick={() => setRounds(fixRounds === 2 ? 1 : 2)}>Allow a second fix round</Button>}
    {(!compact || auditor || (maker && deepSeek(maker))) && <p className="col-span-full text-sm text-muted-foreground">
      DeepSeek can’t audit. It has 20 minutes across its own turns.
    </p>}
  </div>;
}
