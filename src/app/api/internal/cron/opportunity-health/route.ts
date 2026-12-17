import { verifyCronBearer } from "@/server/http/cron-auth";
import { cronRoute } from "@/server/http/cron-route";
import { runOpportunityHealthCron } from "@/server/opportunity-health/opportunity-health-cron.service";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Scheduler entry point: `Authorization: Bearer $CRON_SECRET`. Database-only; returns counts, or 202 at once with `?background=1`. */
export const POST = cronRoute("opportunity-health", verifyCronBearer, () => runOpportunityHealthCron());

/** Vercel Cron Jobs call with GET (same bearer check). */
export const GET = POST;
