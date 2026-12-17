import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import { markCrmReauthRequired } from "@/server/crm/crm-reauth";

/**
 * HubSpot refused our grant (app uninstalled, access revoked, scopes removed).
 * Keep the integration row and synced CRM data, flag it, and require an
 * admin to reconnect. Idempotent: only CONNECTED → REAUTH_REQUIRED is audited.
 */
export async function markHubSpotReauthRequired(
  auth: AuthContext,
  integrationId: string,
  opts: { actor?: "USER" | "SYSTEM" } = {},
): Promise<void> {
  await markCrmReauthRequired(auth, "HUBSPOT", integrationId, opts);
}
