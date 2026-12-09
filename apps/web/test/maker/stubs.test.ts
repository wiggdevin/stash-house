// @vitest-environment node
/**
 * Maker-layer scaffold (integrator): every maker route checks the caller first. This file asserts only the 403, so it
 * stays green while builders replace the 501 stubs; behaviour tests live in each builder's own test folder.
 */
import { describe, expect, it } from "vitest";
import * as r0 from "@/app/api/makes/route";
import * as r1 from "@/app/api/makes/[makeId]/route";
import * as r2 from "@/app/api/makes/[makeId]/export/route";
import * as r3 from "@/app/api/makes/[makeId]/save/route";
import * as r4 from "@/app/export/frame/[canvasId]/[nodeId]/route";
import * as r5 from "@/app/api/facets/route";
import * as r6 from "@/app/api/pills/route";
import * as r7 from "@/app/api/pills/[id]/route";
import * as r8 from "@/app/api/searches/recent/route";
import * as r9 from "@/app/api/boards/[id]/merge/route";
import * as r10 from "@/app/api/boards/[id]/duplicate/route";
import * as r11 from "@/app/api/boards/[id]/prefs/route";
import * as r12 from "@/app/api/fonts/route";
import * as r13 from "@/app/api/makes/[makeId]/brand-kit/route";
import * as r14 from "@/app/api/makes/[makeId]/site/build/route";
import * as r15 from "@/app/api/makes/[makeId]/site/edit/route";
import * as r16 from "@/app/api/makes/[makeId]/site/versions/route";
import * as r17 from "@/app/api/makes/[makeId]/site/export/route";
import * as r18 from "@/app/makes/site/[makeId]/[rev]/[[...path]]/route";
import * as r19 from "@/app/api/makes/[makeId]/clip/render/route";
import * as r20 from "@/app/api/makes/[makeId]/recipe/route";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (req: Request, ctx?: any) => Promise<Response>;
const ROUTES: [string, string, Handler][] = [
  ["GET", "/api/makes", r0.GET],
  ["POST", "/api/makes", r0.POST],
  ["GET", "/api/makes/[makeId]", r1.GET],
  ["PATCH", "/api/makes/[makeId]", r1.PATCH],
  ["DELETE", "/api/makes/[makeId]", r1.DELETE],
  ["POST", "/api/makes/[makeId]/export", r2.POST],
  ["POST", "/api/makes/[makeId]/save", r3.POST],
  ["GET", "/export/frame/[canvasId]/[nodeId]", r4.GET],
  ["GET", "/api/facets", r5.GET],
  ["GET", "/api/pills", r6.GET],
  ["POST", "/api/pills", r6.POST],
  ["PATCH", "/api/pills/[id]", r7.PATCH],
  ["DELETE", "/api/pills/[id]", r7.DELETE],
  ["GET", "/api/searches/recent", r8.GET],
  ["POST", "/api/searches/recent", r8.POST],
  ["DELETE", "/api/searches/recent", r8.DELETE],
  ["POST", "/api/boards/b_1/merge", r9.POST],
  ["POST", "/api/boards/[id]/duplicate", r10.POST],
  ["GET", "/api/boards/[id]/prefs", r11.GET],
  ["PUT", "/api/boards/[id]/prefs", r11.PUT],
  ["GET", "/api/fonts", r12.GET],
  ["POST", "/api/makes/[makeId]/brand-kit", r13.POST],
  ["POST", "/api/makes/[makeId]/site/build", r14.POST],
  ["POST", "/api/makes/[makeId]/site/edit", r15.POST],
  ["GET", "/api/makes/[makeId]/site/versions", r16.GET],
  ["POST", "/api/makes/[makeId]/site/export", r17.POST],
  ["GET", "/makes/site/[makeId]/[rev]/[[...path]]", r18.GET],
  ["POST", "/api/makes/[makeId]/clip/render", r19.POST],
  ["GET", "/api/makes/[makeId]/clip/render", r19.GET],
  ["POST", "/api/makes/[makeId]/recipe", r20.POST],
];

const PARAMS = Promise.resolve({ makeId: `m_${"a".repeat(32)}`, id: "b_1", canvasId: "c_1", nodeId: "n_1", rev: "1", path: ["index.html"] });

describe("maker-layer routes", () => {
  it.each(ROUTES)("%s %s refuses a foreign host", async (method, path, handler) => {
    const res = await handler(new Request(`http://evil.example${path}`, { method, headers: { host: "evil.example" } }), { params: PARAMS });
    expect(res.status).toBe(403);
  });

  it("lets the site preview answer the sandboxed iframe (cross-site fetch, loopback host)", async () => {
    const preview = ROUTES.find(([, p]) => p.startsWith("/makes/site/"))![2];
    const headers = { host: "127.0.0.1:5330", "sec-fetch-site": "cross-site", origin: "null" };
    const res = await preview(new Request("http://127.0.0.1:5330/makes/site/m/1/index.html", { headers }), { params: PARAMS });
    expect(res.status).not.toBe(403); // 501 now; the real route (Maker-D) may answer 200 or 404
  });
});
