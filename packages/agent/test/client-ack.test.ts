import { createCanvasDoc } from "@stash/doc";
import type { CanvasChromeConfig } from "@stash/schema";
import { describe, expect, it } from "vitest";
import { clientAckErrorText, clientAckProblem } from "../src/client-ack";
import { TOOL_HANDLERS as H } from "../src/tools";
import { callMcpTool, makeTestCtx, parseUntrusted, type RouteFn } from "./helpers";

const nack = (status: string, reason: string, error: string, extra: Record<string, unknown> = {}) =>
  ({ ok: false, commandId: "cmd_1", status, reason, error, ...extra });

describe("client acknowledgements", () => {
  it("reads success, every failure status, older servers and HTTP refusals", () => {
    expect(clientAckProblem(200, { ok: true, commandId: "cmd_1" })).toBeNull();
    expect(clientAckProblem(200, { ok: true, commandId: "cmd_1", result: { skipped: true, reason: "follow_off", href: "/x" } })).toBeNull();
    for (const [status, reason] of [["rejected", "push_failed"], ["cancelled", "run_ended"], ["timeout", "timeout"], ["stale", "superseded"], ["failed", "navigation_mismatch"]]) {
      expect(clientAckProblem(200, nack(status!, reason!, "no"))).toEqual({ status, reason, error: "no" });
    }
    // older server: no status or reason
    expect(clientAckProblem(200, { ok: false, commandId: "cmd_1", error: "Browser did not acknowledge client command in time" }))
      .toEqual({ status: "failed", error: "Browser did not acknowledge client command in time" });
    // a success flag that is not literally true, an empty body, an unknown status and a bad reason token
    expect(clientAckProblem(200, { ok: "yes" })).toMatchObject({ status: "failed" });
    expect(clientAckProblem(200, null)).toEqual({ status: "failed", error: "the browser did not confirm the command" });
    expect(clientAckProblem(200, nack("exploded", "Bad Reason!", "x"))).toEqual({ status: "failed", error: "x" });
    // route refusals before dispatch
    expect(clientAckProblem(404, { error: "Agent run is not live" })).toEqual({ status: "rejected", reason: "run_not_live", error: "Agent run is not live" });
    expect(clientAckProblem(403, { error: "Agent run does not belong to this workspace or actor" })).toMatchObject({ status: "rejected", reason: "forbidden" });
    expect(clientAckProblem(500, "oops")).toEqual({ status: "rejected", error: "HTTP 500" });
    // error text is one clipped line
    const long = clientAckProblem(200, nack("failed", "client_error", `a\nb${"x".repeat(1000)}`))!;
    expect(long.error.startsWith("a b")).toBe(true);
    expect(long.error.length).toBe(300);
    expect(clientAckErrorText("navigate", { status: "timeout", reason: "timeout", error: "no answer" }))
      .toBe("ui_command navigate was not applied: no answer (timeout). The browser did not answer in time and may still apply it later; check the page before you send it again.");
  });

  it("ui_command turns every negative acknowledgement into an MCP error and keeps successes", async () => {
    let reply: [number, unknown] = [200, { ok: true, commandId: "cmd_1", result: { applied: true } }];
    const { ctx, calls } = makeTestCtx({ routes: { "POST /agent/client-command": () => reply } });

    const ok = await callMcpTool(ctx, "ui_command", { command: { type: "navigate", href: "/library" } });
    expect(ok.isError).toBe(false);
    expect(parseUntrusted(ok.text)).toEqual({ ok: true, commandId: "cmd_1", result: { applied: true } });
    expect(calls.at(-1)!.body).toEqual({ runId: ctx.config.runId, command: { type: "navigate", href: "/library" } });

    reply = [200, { ok: true, commandId: "cmd_2", result: { skipped: true, reason: "follow_off", href: "/library" } }];
    expect((await callMcpTool(ctx, "ui_command", { command: { type: "navigate", href: "/library" } })).isError).toBe(false);

    const cases: Array<[[number, unknown], RegExp]> = [
      [[200, nack("failed", "filters_mismatch", "filters did not match", { result: { expected: { q: "a" }, actual: { q: "b" } } })], /^ui_command apply_filters was not applied: filters did not match \(filters_mismatch\)\. The browser did not apply it/],
      [[200, nack("timeout", "timeout", "Browser did not acknowledge client command in time")], /\(timeout\)\. The browser did not answer in time and may still apply it later/],
      [[200, nack("stale", "superseded", "a newer command replaced it")], /\(superseded\)\. A newer UI command or the person's own navigation replaced it before it was confirmed; check the page/],
      [[200, nack("failed", "redirected", "The server redirected navigation to /b/x to /auth/sign-in")], /to \/auth\/sign-in \(redirected\)\. The server sent the page somewhere else .*redirected the same way\./],
      [[200, nack("cancelled", "run_ended", "Agent run ended")], /\(run_ended\)\. The run ended/],
      [[200, nack("rejected", "push_failed", "could not reach the tab")], /\(push_failed\)\. Nothing reached the browser/],
      [[200, { ok: false, commandId: "cmd_9", error: "legacy failure" }], /legacy failure \(failed\)/],
      [[404, { error: "Agent run is not live" }], /Agent run is not live \(run_not_live\)/],
    ];
    for (const [r, want] of cases) {
      reply = r;
      const res = await callMcpTool(ctx, "ui_command", { command: { type: "apply_filters", query: { q: "a" } } });
      expect(res.isError).toBe(true);
      expect(res.text).toMatch(want);
      // the browser's own details stay out of the error
      expect(res.text).not.toContain("expected");
    }
  });

  it("manage_chrome saves the toolbar and warns only when an open tab refused the refresh", async () => {
    let config: CanvasChromeConfig | null = null;
    let refresh: [number, unknown] = [200, nack("failed", "no_handler", "no handler for chrome:refresh")];
    const { ctx, calls } = makeTestCtx({
      canvas: createCanvasDoc(),
      routes: {
        "GET /chrome": () => [200, { config }],
        "PUT /chrome": (c) => { config = c.body.config; return [200, { config }]; },
        "POST /agent/client-command": () => refresh,
      } satisfies Record<string, RouteFn>,
    });
    const tool = { id: "macro", name: "Macro", icon: "grid", placement: "rail" as const, order: 50, action: { kind: "prompt" as const, prompt: "tidy" } };
    const refused = parseUntrusted(await H.manage_chrome(ctx, { action: "upsert_tool", tool }));
    expect(refused.config.tools.some((t: { id: string }) => t.id === "macro")).toBe(true);
    expect(refused.warnings).toEqual(["the open tab did not refresh its toolbar (no_handler); reload the page to see the change"]);
    expect(calls.at(-1)!.body).toMatchObject({ command: { type: "activate_action", actionId: "chrome:refresh" }, timeoutMs: 1500 });

    for (const quiet of [[200, nack("timeout", "timeout", "no tab answered")], [404, { error: "Agent run is not live" }], [200, { ok: true, commandId: "c" }]] as Array<[number, unknown]>) {
      refresh = quiet;
      expect(parseUntrusted(await H.manage_chrome(ctx, { action: "upsert_tool", tool })).warnings).toBeUndefined();
    }
  });
});
