import { crmStatusRoutes } from "@/server/crm/crm-routes";

export const dynamic = "force-dynamic";

/** Zoho CRM connection status (any member) and ADMIN disconnect. Never includes token material. */
const routes = crmStatusRoutes("ZOHO_CRM");
export const GET = routes.GET;
export const DELETE = routes.DELETE;
