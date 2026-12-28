import { readAuthConfig } from "@/lib/auth/config";
import { pageStoreScope } from "@/lib/auth/page-context";
import { ConnectExtension } from "./ConnectExtension";

export const dynamic = "force-dynamic";

/** /connect-extension: approve the Stash House Saver browser extension (slice 1E). */
export default async function ConnectExtensionPage() {
  if (readAuthConfig().mode === "google") await pageStoreScope("fenced-5");
  return (
    <div className="mx-auto max-w-3xl pt-7 text-white">
      <h1 className="text-base font-medium">Connect the Saver extension</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Saver sends the image or video you choose, its address, the page address and title to your Stash House server.
        Nothing else, nowhere else. Saves are marked “rights not reviewed”.
      </p>
      <ConnectExtension />
    </div>
  );
}
