import { CreatableKindSchema } from "@stash/schema";
import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import { NewItemForm } from "./_components/NewItemForm";

export default async function NewItemPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (readAuthConfig().mode === "google") await pageStoreScope("shared");
  const raw = (await searchParams).kind;
  const kind = CreatableKindSchema.safeParse(Array.isArray(raw) ? raw[0] : raw);
  return <NewItemForm initialKind={kind.success ? kind.data : "recipe"} saveByAddress={process.env.STASH_ASSISTANT_SAVE_URL === "1"} />;
}
