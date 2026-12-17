import { verifyCronBearer } from "@/server/http/cron-auth";
import { cronRoute } from "@/server/http/cron-route";
import { runHubSpotCronSync } from "@/server/integrations/hubspot/hubspot-cron.service";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Scheduler entry point: `Authorization: Bearer $CRON_SECRET`. Returns counts only, or 202 at once with `?background=1`. */
export const POST = cronRoute("hubspot-sync", verifyCronBearer, () => runHubSpotCronSync());

/** Vercel Cron Jobs call with GET (same bearer check). */
export const GET = POST;
