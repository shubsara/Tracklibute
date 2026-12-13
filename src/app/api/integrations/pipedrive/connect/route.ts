import { crmConnectRoute } from "@/server/crm/crm-routes";

export const dynamic = "force-dynamic";

/** ADMIN: start read-only Pipedrive OAuth for the whole organization. */
export const GET = crmConnectRoute("PIPEDRIVE");
