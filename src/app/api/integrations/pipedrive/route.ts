import { crmStatusRoutes } from "@/server/crm/crm-routes";

export const dynamic = "force-dynamic";

/** Pipedrive connection status (any member) and ADMIN disconnect. Never includes token material. */
const routes = crmStatusRoutes("PIPEDRIVE");
export const GET = routes.GET;
export const DELETE = routes.DELETE;
