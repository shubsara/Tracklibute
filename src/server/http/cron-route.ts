import "server-only";

import { after } from "next/server";

import { log } from "@/lib/log";

import { errorResponse, json } from "./route";

/**
 * `?background=1` (or `true`) asks a cron route to answer 202 at once and run
 * the sync after the response, within the same function's maxDuration.
 *
 * For outside schedulers with a short request timeout (cron-job.org closes
 * the connection after 30 s, and counts that as a failed run; a Gmail
 * backfill call takes minutes). Without the flag the route waits and
 * returns the run summary, as the GitHub Actions workflow expects.
 */
export function wantsBackground(request: Request): boolean {
  const flag = new URL(request.url).searchParams.get("background");
  return flag === "1" || flag === "true";
}

/**
 * Shared handler for `/api/internal/cron/*`: check the bearer secret first
 * (401/503 before any work), then run in the foreground or the background.
 * Overlapping calls are safe because each integration's sync takes a lease.
 */
export function cronRoute(name: string, verify: (headers: Headers) => void, run: () => Promise<unknown>) {
  return async function handler(request: Request): Promise<Response> {
    try {
      verify(request.headers);
      if (wantsBackground(request)) {
        after(() =>
          run().then(
            () => log.info("cron.background_run_done", { job: name }),
            (err: unknown) => log.warn("cron.background_run_failed", { job: name, errorName: err instanceof Error ? err.name : typeof err }),
          ),
        );
        return json({ data: { accepted: true, job: name, mode: "background" } }, 202);
      }
      return json({ data: await run() });
    } catch (err) {
      return errorResponse(err);
    }
  };
}
