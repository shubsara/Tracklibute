import { runCrmCronSync } from "@/server/crm/crm-cron.service";
import { verifyCronBearer } from "@/server/http/cron-auth";
import { errorResponse, json } from "@/server/http/route";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Scheduler entry point for every CRM (HubSpot, Pipedrive, Zoho CRM):
 * `Authorization: Bearer $CRON_SECRET`. Returns counts only.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    verifyCronBearer(request.headers);
    return json({ data: await runCrmCronSync() });
  } catch (err) {
    return errorResponse(err);
  }
}

/** Vercel Cron Jobs call with GET (same bearer check). */
export const GET = POST;
