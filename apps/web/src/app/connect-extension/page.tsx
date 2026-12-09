import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import Link from "@/lib/auth/scoped-link";
import { ConnectExtension } from "./ConnectExtension";

export const dynamic = "force-dynamic";

/** /connect-extension: approve the Stash House Saver browser extension (slice 1E). */
export default async function ConnectExtensionPage() {
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-5");
  return (
    <main className="mx-auto max-w-3xl px-5 py-10 text-white">
      <Link href="/" className="text-sm text-muted-foreground hover:text-white">
        ← Back to Stash House
      </Link>
      <h1 className="mt-6 text-3xl font-semibold">Connect the Saver extension</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        Saver sends the image or video you choose, its address, the page address and title to your Stash House server.
        Nothing else, nowhere else. Saves are marked “rights not reviewed”.
      </p>
      <ConnectExtension />
    </main>
  );
}
