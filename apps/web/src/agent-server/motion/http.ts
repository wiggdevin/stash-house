/** What the motion routes share: how a body is read, and how a refusal is answered. */
import type { z } from "zod";
import { errorResponse, AgentHttpError } from "../errors";
import { apiRoute } from "@/lib/api-kit";
import { isJsonRequest, readCapped } from "@/library/server/http";
import { motionErrorResponse } from "./calls";
import { issueLines, listProblems } from "./specs";

export const NO_STORE = { "cache-control": "no-store" } as const;
export async function readBody(req: Request, max: number): Promise<unknown> {
  if (!isJsonRequest(req)) throw new AgentHttpError(415, "send the call as application/json");
  const raw = await readCapped(req, max);
  if (!raw) throw new AgentHttpError(413, `the call is over ${max} bytes`);
  try { return JSON.parse(new TextDecoder().decode(raw)); } catch { throw new AgentHttpError(400, "the call is not valid JSON"); }
}
export const motionRoute = <A extends unknown[]>(path: string, method: string, handler: (req: Request, ...args: A) => Response | Promise<Response>) =>
  apiRoute(path, method, async (req: Request, ...args: A) => { try { return await handler(req, ...args); } catch (e) { return motionErrorResponse(e) ?? errorResponse(e); } });
/** A body in the shape a route takes. What is wrong with it is said in words, place by place, not as a schema dump. */
export async function parseBody<S extends z.ZodType>(req: Request, schema: S, max = 64 * 1024): Promise<z.infer<S>> {
  const parsed = schema.safeParse(await readBody(req, max));
  if (!parsed.success) throw new AgentHttpError(400, listProblems("This call was not understood:", issueLines(parsed.error.issues, "body"), 4000));
  return parsed.data;
}
export function revisionOf(value: string): number {
  if (!/^[1-9]\d{0,6}$/.test(value)) throw new AgentHttpError(400, "a revision is a whole number from 1");
  return Number(value);
}
