import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import { type CrmSyncMode, type CrmSyncOptions, type CrmSyncOutcome, type CrmSyncResult, syncCrm } from "@/server/crm/crm-sync.service";

/**
 * HubSpot sync: the shared read-only CRM sync engine run for HubSpot (same
 * behaviour, messages and audit events as before the engine was shared).
 */
export { FULL_RECONCILE_EVERY_MS, LEASE_SECONDS } from "@/server/crm/crm-sync.service";

export type HubSpotSyncMode = CrmSyncMode;
export type HubSpotSyncOutcome = CrmSyncOutcome;
export type HubSpotSyncResult = CrmSyncResult;
export type HubSpotSyncOptions = CrmSyncOptions;

export function syncHubSpot(auth: AuthContext, opts: HubSpotSyncOptions): Promise<HubSpotSyncResult> {
  return syncCrm(auth, "HUBSPOT", opts);
}
