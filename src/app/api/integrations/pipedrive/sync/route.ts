import { crmSyncRoute } from "@/server/crm/crm-routes";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** ADMIN: "Sync now" (read-only). A completed sync re-evaluates Opportunity Health. */
export const POST = crmSyncRoute("PIPEDRIVE");
