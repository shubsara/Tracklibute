import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import type { CrmProviderKey } from "@/domain/crm/providers";
import type { CrmSource } from "@/domain/crm/types";
import type { AuthorizationStart, ConnectionResult } from "@/domain/integrations/adapter";
import { getEnv } from "@/lib/env";
import type { OAuthPurpose } from "@/server/auth/oauth-state";
import { createHubSpotCrmSource, HubSpotIntegrationAdapter } from "@/server/integrations/hubspot/hubspot.adapter";
import { getHubSpotSettings } from "@/server/integrations/hubspot/hubspot.oauth";
import type { Clock } from "@/server/integrations/pacing";
import { createPipedriveCrmSource, PipedriveIntegrationAdapter } from "@/server/integrations/pipedrive/pipedrive.adapter";
import { getPipedriveSettings } from "@/server/integrations/pipedrive/pipedrive.oauth";
import { createZohoCrmSource, ZohoIntegrationAdapter } from "@/server/integrations/zoho/zoho.adapter";
import { getZohoSettings } from "@/server/integrations/zoho/zoho.oauth";

/**
 * One entry per CRM plug-in: how to check its configuration, start and finish
 * the OAuth flow, and open a read-only CrmSource for a sync run. Everything
 * else (connection lifecycle, sync engine, cron, health) is shared.
 */
/** The OAuth half of a CRM adapter (CRM apps need no redirect URI, nonce or PKCE per call). */
export interface CrmOAuthAdapter {
  beginAuthorization(): Promise<AuthorizationStart>;
  completeAuthorization(input: { requestUrl: string; state: string }): Promise<ConnectionResult>;
}

export interface CrmConnector {
  readonly provider: CrmProviderKey;
  readonly oauthPurpose: OAuthPurpose;
  /** Throws ServiceUnavailableError when the app's OAuth client is not configured. */
  assertConfigured(): void;
  adapter(): CrmOAuthAdapter;
  createSource(auth: AuthContext, integrationId: string, opts: { actor: "USER" | "SYSTEM"; clock: Clock }): CrmSource;
  syncBudgetSeconds(): number;
}

const defaults: Record<CrmProviderKey, () => CrmOAuthAdapter> = {
  HUBSPOT: () => new HubSpotIntegrationAdapter(),
  PIPEDRIVE: () => new PipedriveIntegrationAdapter(),
  ZOHO_CRM: () => new ZohoIntegrationAdapter(),
};
const adapters = new Map<CrmProviderKey, CrmOAuthAdapter>();

/** Test hook: replace (or with null, reset) one provider's OAuth adapter. */
export function setCrmIntegrationAdapter(provider: CrmProviderKey, adapter: CrmOAuthAdapter | null): void {
  if (adapter) adapters.set(provider, adapter);
  else adapters.delete(provider);
}

function adapterFor(provider: CrmProviderKey): CrmOAuthAdapter {
  let a = adapters.get(provider);
  if (!a) {
    a = defaults[provider]();
    adapters.set(provider, a);
  }
  return a;
}

const connectors: Record<CrmProviderKey, CrmConnector> = {
  HUBSPOT: {
    provider: "HUBSPOT",
    oauthPurpose: "hubspot",
    assertConfigured: () => void getHubSpotSettings(),
    adapter: () => adapterFor("HUBSPOT"),
    createSource: (auth, id, opts) => createHubSpotCrmSource(auth, id, opts),
    syncBudgetSeconds: () => getEnv().HUBSPOT_SYNC_RUN_BUDGET_SECONDS,
  },
  PIPEDRIVE: {
    provider: "PIPEDRIVE",
    oauthPurpose: "pipedrive",
    assertConfigured: () => void getPipedriveSettings(),
    adapter: () => adapterFor("PIPEDRIVE"),
    createSource: (auth, id, opts) => createPipedriveCrmSource(auth, id, opts),
    syncBudgetSeconds: () => getEnv().CRM_SYNC_RUN_BUDGET_SECONDS,
  },
  ZOHO_CRM: {
    provider: "ZOHO_CRM",
    oauthPurpose: "zoho_crm",
    assertConfigured: () => void getZohoSettings(),
    adapter: () => adapterFor("ZOHO_CRM"),
    createSource: (auth, id, opts) => createZohoCrmSource(auth, id, opts),
    syncBudgetSeconds: () => getEnv().CRM_SYNC_RUN_BUDGET_SECONDS,
  },
};

export function getCrmConnector(provider: CrmProviderKey): CrmConnector {
  return connectors[provider];
}
