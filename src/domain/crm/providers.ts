import type { IntegrationProviderKey } from "@/domain/integrations/providers";

/**
 * The CRMs Tracklibute can mirror (read-only). An organization connects at
 * most ONE of them at a time: the CRM mirror and Opportunity Health read a
 * single CRM (enforced by a partial unique index as well).
 */
export const CRM_PROVIDERS = ["HUBSPOT", "PIPEDRIVE", "ZOHO_CRM"] as const satisfies readonly IntegrationProviderKey[];
export type CrmProviderKey = (typeof CRM_PROVIDERS)[number];

export interface CrmProviderMeta {
  readonly provider: CrmProviderKey;
  readonly displayName: string;
  /** Prefix of audit and log events, e.g. "pipedrive.sync_started". */
  readonly eventPrefix: "hubspot" | "pipedrive" | "zoho_crm";
  /** URL segment under /api/integrations/ and the settings notice query key. */
  readonly slug: "hubspot" | "pipedrive" | "zoho";
  /** Label of the external account id (portal, company, organization). */
  readonly accountLabel: string;
}

export const CRM_PROVIDER_META: Record<CrmProviderKey, CrmProviderMeta> = {
  HUBSPOT: { provider: "HUBSPOT", displayName: "HubSpot", eventPrefix: "hubspot", slug: "hubspot", accountLabel: "Portal" },
  PIPEDRIVE: { provider: "PIPEDRIVE", displayName: "Pipedrive", eventPrefix: "pipedrive", slug: "pipedrive", accountLabel: "Company" },
  ZOHO_CRM: { provider: "ZOHO_CRM", displayName: "Zoho CRM", eventPrefix: "zoho_crm", slug: "zoho", accountLabel: "Organization" },
};

export function isCrmProvider(p: string): p is CrmProviderKey {
  return (CRM_PROVIDERS as readonly string[]).includes(p);
}
