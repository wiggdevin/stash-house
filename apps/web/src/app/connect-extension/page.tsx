import { ArrowLeft } from "lucide-react";
import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import Link from "@/lib/auth/scoped-link";
import { control } from "@/ui";
import { ConnectExtension } from "./ConnectExtension";

export const dynamic = "force-dynamic";

/** /connect-extension: approve the Stash House Saver browser extension (slice 1E). */
export default async function ConnectExtensionPage() {
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-5");
  return (
    <main className="mx-auto max-w-3xl px-5 py-4 sm:py-10 text-white">
      <Link href="/" className={`${control("quiet", "sm")} connect-link -ml-3`}><ArrowLeft aria-hidden className="size-4" />Back to Stash House</Link>
      <h1 className="mt-block text-base font-medium">Connect the Saver extension</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Saver sends the image or video you choose, its address, the page address and title to your Stash House server.
        Nothing else, nowhere else. Saves are marked “rights not reviewed”.
      </p>
      <ConnectExtension />
    </main>
  );
}
