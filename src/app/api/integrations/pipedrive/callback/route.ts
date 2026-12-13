import { crmCallbackRoute } from "@/server/crm/crm-routes";

export const dynamic = "force-dynamic";
// The first sync runs in `after()`, time-boxed by CRM_SYNC_RUN_BUDGET_SECONDS.
export const maxDuration = 300;

/** Pipedrive redirects here after consent. Requires an authenticated ADMIN session. */
export const GET = crmCallbackRoute("PIPEDRIVE");
