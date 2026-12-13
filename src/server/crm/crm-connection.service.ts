import "server-only";

import type { Integration } from "@/generated/prisma/client";
import { type AuthContext, requireRole } from "@/domain/auth/auth-context";
import { CRM_PROVIDER_META, CRM_PROVIDERS, type CrmProviderKey } from "@/domain/crm/providers";
import { ConflictError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { log } from "@/lib/log";
import { recordAudit } from "@/server/audit/audit-log";
import type { OAuthTransaction } from "@/server/auth/oauth-state";
import { type Tx, withOrgScope } from "@/server/db/org-scope";
import { encryptCredentialsFor } from "@/server/integrations/integrations.service";
import { getOpportunityHealthStatus, type OpportunityHealthStatusDTO } from "@/server/opportunity-health/opportunity-health.service";

import { getCrmConnector } from "./crm-connector";

/**
 * A CRM (HubSpot, Pipedrive or Zoho CRM) is ONE org-wide integration
 * (owner_user_id IS NULL), connected and disconnected by an ADMIN/OWNER.
 * An organization has at most one active CRM at a time. Read-only: no CRM
 * write is ever performed.
 */
export interface CrmStatusDTO {
  provider: CrmProviderKey;
  connected: boolean;
  status: Integration["status"] | "NOT_CONNECTED";
  /** HubSpot portal / Pipedrive company / Zoho CRM organization id. */
  accountId: string | null;
  scopes: string[];
  lastSyncedAt: string | null;
  lastSyncAttemptAt: string | null;
  fullSyncedAt: string | null;
  lastError: string | null;
  syncInProgress: boolean;
  deals: number;
  openDeals: number;
  /** Deals whose open/closed status could not be determined; excluded from Opportunity Health. */
  unknownStatusDeals: number;
  /** "OK" | "UNAVAILABLE" | null (never attempted); see pipelineMetadataError for a safe reason code. */
  pipelineMetadataStatus: string | null;
  pipelineMetadataError: string | null;
  owners: number;
  unmappedOwners: number;
  /** The CRM this organization currently has connected (any provider), if any. */
  activeCrm: CrmProviderKey | null;
  /** Whether Opportunity Health is installed, its last run and any unresolved post-sync failure. */
  opportunityHealth: OpportunityHealthStatusDTO;
}

const ACTIVE_STATUSES = ["CONNECTED", "REAUTH_REQUIRED", "ERROR"] as const;

export async function findCrmIntegration(auth: AuthContext, provider: CrmProviderKey) {
  return withOrgScope(auth, (tx) =>
    tx.integration.findFirst({ where: { organizationId: auth.organizationId, provider, ownerUserId: null } }),
  );
}

async function activeCrmIn(tx: Tx, auth: AuthContext) {
  return tx.integration.findFirst({
    where: { organizationId: auth.organizationId, ownerUserId: null, provider: { in: [...CRM_PROVIDERS] }, status: { in: [...ACTIVE_STATUSES] } },
    select: { id: true, provider: true, status: true },
    orderBy: { createdAt: "asc" },
  });
}

/** The organization's active CRM integration (connected, needing reauth, or in error), if any. */
export async function findActiveCrmIntegration(auth: AuthContext) {
  return withOrgScope(auth, (tx) =>
    tx.integration.findFirst({
      where: { organizationId: auth.organizationId, ownerUserId: null, provider: { in: [...CRM_PROVIDERS] }, status: { in: [...ACTIVE_STATUSES] } },
      orderBy: { createdAt: "asc" },
    }),
  );
}

export async function getCrmStatus(auth: AuthContext, provider: CrmProviderKey): Promise<CrmStatusDTO> {
  const opportunityHealth = await getOpportunityHealthStatus(auth);
  return withOrgScope(auth, async (tx) => {
    const row = await tx.integration.findFirst({
      where: { organizationId: auth.organizationId, provider, ownerUserId: null },
      select: {
        id: true,
        status: true,
        externalAccountId: true,
        scopes: true,
        lastSyncedAt: true,
        lastSyncAttemptAt: true,
        fullSyncedAt: true,
        lastError: true,
        syncLeaseExpiresAt: true,
        pipelineMetadataStatus: true,
        pipelineMetadataError: true,
      },
    });
    const activeRow = await activeCrmIn(tx, auth);
    const scope = { organizationId: auth.organizationId, integrationId: row?.id ?? "00000000-0000-0000-0000-000000000000" };
    const [deals, openDeals, unknownStatusDeals, owners, unmappedOwners] = row
      ? await Promise.all([
          tx.crmDeal.count({ where: { ...scope, archivedAt: null } }),
          tx.crmDeal.count({ where: { ...scope, archivedAt: null, isClosed: false } }),
          tx.crmDeal.count({ where: { ...scope, archivedAt: null, isClosed: null } }),
          tx.crmOwner.count({ where: { ...scope, archived: false } }),
          tx.crmOwner.count({ where: { ...scope, archived: false, mapping: null } }),
        ])
      : [0, 0, 0, 0, 0];
    const active = row && row.status !== "PENDING" && row.status !== "DISCONNECTED";
    return {
      provider,
      connected: row?.status === "CONNECTED",
      status: active ? row.status : row?.status === "DISCONNECTED" ? "DISCONNECTED" : "NOT_CONNECTED",
      accountId: active ? row.externalAccountId : null,
      scopes: active ? row.scopes : [],
      lastSyncedAt: row?.lastSyncedAt?.toISOString() ?? null,
      lastSyncAttemptAt: row?.lastSyncAttemptAt?.toISOString() ?? null,
      fullSyncedAt: row?.fullSyncedAt?.toISOString() ?? null,
      lastError: row?.lastError ?? null,
      syncInProgress: Boolean(row?.syncLeaseExpiresAt && row.syncLeaseExpiresAt > new Date()),
      deals,
      openDeals,
      unknownStatusDeals,
      pipelineMetadataStatus: active ? row.pipelineMetadataStatus : null,
      pipelineMetadataError: active ? row.pipelineMetadataError : null,
      owners,
      unmappedOwners,
      activeCrm: (activeRow?.provider as CrmProviderKey | undefined) ?? null,
      opportunityHealth,
    };
  });
}

function oneCrmConflict(provider: CrmProviderKey, other: CrmProviderKey): ConflictError {
  return new ConflictError(
    `${CRM_PROVIDER_META[other].displayName} is already connected. Disconnect it before connecting ${CRM_PROVIDER_META[provider].displayName}; Tracklibute reads one CRM per organization.`,
  );
}

/** Step 1: authorization URL + a transaction bound to THIS admin and organization. */
export async function startCrmConnect(
  auth: AuthContext,
  provider: CrmProviderKey,
): Promise<{ url: string; transaction: Omit<OAuthTransaction, "exp"> }> {
  requireRole(auth, "ADMIN");
  const connector = getCrmConnector(provider);
  connector.assertConfigured();
  const other = await withOrgScope(auth, (tx) => activeCrmIn(tx, auth));
  if (other && other.provider !== provider) throw oneCrmConflict(provider, other.provider as CrmProviderKey);
  const start = await connector.adapter().beginAuthorization();
  const meta = CRM_PROVIDER_META[provider];
  await withOrgScope(auth, (tx) => recordAudit(tx, auth, { event: `${meta.eventPrefix}.connect_started`, entityType: "integration" }));
  return {
    url: start.redirectUrl,
    transaction: {
      purpose: connector.oauthPurpose,
      state: start.state,
      nonce: start.nonce,
      codeVerifier: start.codeVerifier,
      userId: auth.userId,
      organizationId: auth.organizationId,
    },
  };
}

/**
 * Remove the CRM mirror for one integration. Opportunity Health
 * recommendations keep their history: they are resolved and unlinked first.
 */
export async function purgeCrmData(tx: Tx, auth: AuthContext, integrationId: string): Promise<void> {
  const org = auth.organizationId;
  await tx.$executeRaw`
    UPDATE recommendations r
       SET deal_id = NULL,
           status = CASE WHEN r.status = 'RESOLVED' THEN r.status ELSE 'RESOLVED'::recommendation_status END,
           resolved_at = coalesce(r.resolved_at, now()),
           updated_at = now()
      FROM crm_deals d
     WHERE r.organization_id = ${org}::uuid AND d.organization_id = ${org}::uuid
       AND r.deal_id = d.id AND d.integration_id = ${integrationId}::uuid`;
  const where = { organizationId: org, integrationId };
  await tx.crmDeal.deleteMany({ where });
  await tx.crmContact.deleteMany({ where });
  await tx.crmCompany.deleteMany({ where });
  await tx.crmOwner.deleteMany({ where });
  await tx.crmPipelineStage.deleteMany({ where });
}

/**
 * Step 2. Organization and acting admin come from the session; the
 * transaction must have been started by the same user in the same org.
 */
export async function completeCrmConnect(
  auth: AuthContext,
  provider: CrmProviderKey,
  requestUrl: string,
  transaction: OAuthTransaction,
): Promise<{ integrationId: string; accountId: string; isFirstConnection: boolean }> {
  requireRole(auth, "ADMIN");
  const meta = CRM_PROVIDER_META[provider];
  if (transaction.userId !== auth.userId || transaction.organizationId !== auth.organizationId) {
    throw new ForbiddenError(`This ${meta.displayName} authorization was started by a different session`);
  }
  const result = await getCrmConnector(provider).adapter().completeAuthorization({
    requestUrl,
    state: transaction.state,
  });

  const out = await withOrgScope(auth, async (tx) => {
    const other = await activeCrmIn(tx, auth);
    if (other && other.provider !== provider) throw oneCrmConflict(provider, other.provider as CrmProviderKey);
    const existing = await tx.integration.findFirst({
      where: { organizationId: auth.organizationId, provider, ownerUserId: null },
      select: { id: true, externalAccountId: true, syncCursor: true, fullSyncedAt: true },
    });
    const row =
      existing ??
      (await tx.integration.create({
        data: { organizationId: auth.organizationId, provider, status: "PENDING", connectedByUserId: auth.userId },
        select: { id: true, externalAccountId: true, syncCursor: true, fullSyncedAt: true },
      }));
    // A different CRM account: its records must not mix with the previous one's.
    const accountChanged = existing !== null && existing.externalAccountId !== null && existing.externalAccountId !== result.externalAccountId;
    if (accountChanged) await purgeCrmData(tx, auth, row.id);

    await tx.integration.update({
      where: { id: row.id },
      data: {
        status: "CONNECTED",
        externalAccountId: result.externalAccountId,
        scopes: [...result.scopes],
        connectedByUserId: auth.userId,
        encryptedCredentials: encryptCredentialsFor(auth.organizationId, row.id, result.credentials),
        tokenExpiresAt: result.tokenExpiresAt,
        lastError: null,
        ...(accountChanged ? { syncCursor: null, backfillCursor: null, fullSyncedAt: null, lastSyncedAt: null } : {}),
      },
    });
    await recordAudit(tx, auth, {
      event: `${meta.eventPrefix}.connected`,
      entityType: "integration",
      entityId: row.id,
      metadata:
        provider === "HUBSPOT"
          ? { hubId: result.externalAccountId, portalChanged: accountChanged, scopes: [...result.scopes] }
          : { accountId: result.externalAccountId, accountChanged, scopes: [...result.scopes] },
    });
    return {
      integrationId: row.id,
      accountId: result.externalAccountId,
      isFirstConnection: existing === null || accountChanged || row.fullSyncedAt === null,
    };
  });
  log.info(`${meta.eventPrefix}.connected`, { organizationId: auth.organizationId, integrationId: out.integrationId });
  return out;
}

/**
 * Disconnect: wipe credentials and checkpoints, remove the CRM mirror,
 * mark DISCONNECTED. No call is made to the CRM (no write of any kind): an
 * admin removes the app in the CRM's own settings to revoke it there.
 */
export async function disconnectCrm(auth: AuthContext, provider: CrmProviderKey): Promise<void> {
  requireRole(auth, "ADMIN");
  const meta = CRM_PROVIDER_META[provider];
  const row = await findCrmIntegration(auth, provider);
  if (!row || row.status === "PENDING" || row.status === "DISCONNECTED") throw new NotFoundError(`${meta.displayName} is not connected`);
  await withOrgScope(auth, async (tx) => {
    await purgeCrmData(tx, auth, row.id);
    await tx.integration.update({
      where: { id: row.id },
      data: {
        status: "DISCONNECTED",
        encryptedCredentials: null,
        tokenExpiresAt: null,
        syncCursor: null,
        backfillCursor: null,
        fullSyncedAt: null,
        pipelineMetadataStatus: null,
        pipelineMetadataError: null,
        syncLeaseExpiresAt: null,
        lastError: null,
      },
    });
    await recordAudit(tx, auth, { event: `${meta.eventPrefix}.disconnected`, entityType: "integration", entityId: row.id });
  });
}
