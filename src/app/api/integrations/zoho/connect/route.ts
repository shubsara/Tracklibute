import { crmConnectRoute } from "@/server/crm/crm-routes";

export const dynamic = "force-dynamic";

/** ADMIN: start read-only Zoho CRM OAuth for the whole organization. */
export const GET = crmConnectRoute("ZOHO_CRM");
