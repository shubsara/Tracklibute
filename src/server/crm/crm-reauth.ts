import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import { CRM_PROVIDER_META, type CrmProviderKey } from "@/domain/crm/providers";
import { log } from "@/lib/log";
import { recordAudit } from "@/server/audit/audit-log";
import { withOrgScope } from "@/server/db/org-scope";

export const reauthMessage = (provider: CrmProviderKey) => {
  const n = CRM_PROVIDER_META[provider].displayName;
  return `${n} access was revoked or is missing permissions. An admin must reconnect ${n}.`;
};

/**
 * The CRM refused our grant (app uninstalled, access revoked, scopes removed).
 * Keep the integration row and synced CRM data, flag it, and require an
 * admin to reconnect. Idempotent: only CONNECTED → REAUTH_REQUIRED is audited.
 */
export async function markCrmReauthRequired(
  auth: AuthContext,
  provider: CrmProviderKey,
  integrationId: string,
  opts: { actor?: "USER" | "SYSTEM" } = {},
): Promise<void> {
  const prefix = CRM_PROVIDER_META[provider].eventPrefix;
  const changed = await withOrgScope(auth, async (tx) => {
    const { count } = await tx.integration.updateMany({
      where: { id: integrationId, organizationId: auth.organizationId, provider, ownerUserId: null, status: "CONNECTED" },
      data: { status: "REAUTH_REQUIRED", lastError: reauthMessage(provider), syncLeaseExpiresAt: null },
    });
    if (count === 0) return false;
    await recordAudit(tx, auth, { event: `${prefix}.reauth_required`, entityType: "integration", entityId: integrationId }, opts);
    return true;
  });
  if (changed) log.warn(`${prefix}.reauth_required`, { organizationId: auth.organizationId, integrationId });
}
