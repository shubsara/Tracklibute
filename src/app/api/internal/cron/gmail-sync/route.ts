import { cronRoute } from "@/server/http/cron-route";
import { runGmailCronSync, verifyCronSecret } from "@/server/integrations/gmail/gmail-cron.service";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * Protected scheduler entry point: `Authorization: Bearer` with CRON_SECRET
 * (or the older GMAIL_SYNC_CRON_SECRET). Not a user endpoint; returns counts
 * only (no mailbox content or addresses), or 202 at once with `?background=1`.
 */
export const POST = cronRoute("gmail-sync", verifyCronSecret, () => runGmailCronSync());

/** Vercel Cron Jobs call with GET (same bearer check). */
export const GET = POST;
