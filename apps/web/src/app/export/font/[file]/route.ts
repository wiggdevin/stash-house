import { apiRoute, scopedOptions } from "@/lib/api-kit";
import { notFound, safeDecode } from "@/library/server/http";
import { interFont } from "@/library/server/export/inter-font";

const path = "/export/font/[file]";
export const GET = apiRoute(path, "GET", async (_req, ctx: { params: Promise<{ file: string }> }) => {
  const bytes = interFont(safeDecode((await ctx.params).file));
  if (!bytes) return notFound("unknown font");
  return new Response(new Uint8Array(bytes), {
    headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" },
  });
});
export const OPTIONS = scopedOptions(path);
