// @vitest-environment node
/** The screenshot download guard: host, redirects, type, size cap, magic bytes and a complete file. */
import { describe, expect, it, vi } from "vitest";
import { fetchScreenshot, IMAGE_MAX_BYTES, ImageFetchError } from "@/maker/web-refs/fetch-image";
import { image, jpeg } from "./helpers";

const PATH = "submissions/2026/08/6a724d2dbf92a890962038.jpg";

describe("fetchScreenshot", () => {
  it("downloads from the asset host with redirects off and reads the pixel size", async () => {
    const f = vi.fn<typeof fetch>(async () => image(jpeg(880, 660)));
    const out = await fetchScreenshot(PATH, 880, f);
    expect(out).toMatchObject({ mime: "image/jpeg", ext: "jpg", width: 880, height: 660 });
    const [url, init] = f.mock.calls[0]!;
    expect(new URL(String(url)).hostname).toBe("assets.awwwards.com");
    expect(init?.redirect).toBe("manual");
  });

  it("refuses a bad path before any request", async () => {
    const f = vi.fn<typeof fetch>();
    await expect(fetchScreenshot("../secret.jpg", 440, f)).rejects.toBeInstanceOf(ImageFetchError);
    await expect(fetchScreenshot("https://evil.example/a.jpg", 440, f)).rejects.toBeInstanceOf(ImageFetchError);
    expect(f).not.toHaveBeenCalled();
  });

  it("refuses redirects, another host, the wrong type, a body over the cap, mismatched bytes and a cut-off file", async () => {
    const cases: [Response, RegExp][] = [
      [new Response(null, { status: 302, headers: { location: "https://assets.awwwards.com/x.jpg" } }), /redirect/],
      [Object.defineProperty(image(jpeg()), "url", { value: "https://evil.example/x.jpg" }), /another host/],
      [image(jpeg(), "text/html"), /not a jpeg/],
      [image(jpeg(880, 660, IMAGE_MAX_BYTES + 10)), /./],
      [image(jpeg(), "image/png"), /do not match/],
      [image(jpeg().slice(0, 200)), /do not match|incomplete/],
      [image(jpeg(1, 1)), /incomplete|size/],
    ];
    for (const [res, msg] of cases) await expect(fetchScreenshot(PATH, 440, async () => res)).rejects.toThrow(msg);
  });
});
