import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import type { OAuthTransaction } from "@/server/auth/oauth-state";
import {
  completeCrmConnect,
  type CrmStatusDTO,
  disconnectCrm,
  findCrmIntegration,
  getCrmStatus,
  purgeCrmData,
  startCrmConnect,
} from "@/server/crm/crm-connection.service";
import { setCrmIntegrationAdapter } from "@/server/crm/crm-connector";

import type { HubSpotIntegrationAdapter } from "./hubspot.adapter";

/**
 * HubSpot connection lifecycle: thin wrappers over the shared CRM connection
 * service (same behaviour, messages and audit events as before).
 */
export type HubSpotStatusDTO = Omit<CrmStatusDTO, "provider" | "accountId" | "activeCrm"> & { hubId: string | null };

export { purgeCrmData };

/** Test hook. */
export function setHubSpotIntegrationAdapter(next: HubSpotIntegrationAdapter): void {
  setCrmIntegrationAdapter("HUBSPOT", next);
}

export function findHubSpotIntegration(auth: AuthContext) {
  return findCrmIntegration(auth, "HUBSPOT");
}

export async function getHubSpotStatus(auth: AuthContext): Promise<HubSpotStatusDTO> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { provider, accountId, activeCrm, ...rest } = await getCrmStatus(auth, "HUBSPOT");
  return { ...rest, hubId: accountId };
}

export function startHubSpotConnect(auth: AuthContext) {
  return startCrmConnect(auth, "HUBSPOT");
}

export async function completeHubSpotConnect(
  auth: AuthContext,
  requestUrl: string,
  transaction: OAuthTransaction,
): Promise<{ integrationId: string; hubId: string; isFirstConnection: boolean }> {
  const r = await completeCrmConnect(auth, "HUBSPOT", requestUrl, transaction);
  return { integrationId: r.integrationId, hubId: r.accountId, isFirstConnection: r.isFirstConnection };
}

export function disconnectHubSpot(auth: AuthContext): Promise<void> {
  return disconnectCrm(auth, "HUBSPOT");
}
