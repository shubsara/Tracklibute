import { runCrmCronSync } from "@/server/crm/crm-cron.service";
import { verifyCronBearer } from "@/server/http/cron-auth";
import { cronRoute } from "@/server/http/cron-route";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Scheduler entry point for every CRM (HubSpot, Pipedrive, Zoho CRM):
 * `Authorization: Bearer $CRON_SECRET`. Returns counts only, or 202 at once
 * with `?background=1`.
 */
export const POST = cronRoute("crm-sync", verifyCronBearer, () => runCrmCronSync());

/** Vercel Cron Jobs call with GET (same bearer check). */
export const GET = POST;
