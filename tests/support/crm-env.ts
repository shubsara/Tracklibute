import type { AuthContext } from "@/domain/auth/auth-context";
import type { CrmProviderKey } from "@/domain/crm/providers";
import { resetEnvCache } from "@/lib/env";
import { encryptCredentialsFor } from "@/server/integrations/integrations.service";

import { FAKE_PIPEDRIVE_CLIENT_ID, FAKE_PIPEDRIVE_CLIENT_SECRET, FakePipedrive, PIPEDRIVE_READ_SCOPES } from "./fake-pipedrive";
import { FAKE_ZOHO_CLIENT_ID, FAKE_ZOHO_CLIENT_SECRET, FakeZoho } from "./fake-zoho";
import { ownerDb } from "./fixtures";

export const PIPEDRIVE_REDIRECT = "http://localhost/api/integrations/pipedrive/callback";
export const ZOHO_REDIRECT = "http://localhost/api/integrations/zoho/callback";
export const CRM_CRON_SECRET = "crm-cron-secret-for-tests-0123456789abc";

/** Start the fake Pipedrive server and point the app's Pipedrive config at it. */
export async function startFakePipedriveEnv(): Promise<FakePipedrive> {
  const pd = await new FakePipedrive().start();
  Object.assign(process.env, {
    PIPEDRIVE_CLIENT_ID: FAKE_PIPEDRIVE_CLIENT_ID,
    PIPEDRIVE_CLIENT_SECRET: FAKE_PIPEDRIVE_CLIENT_SECRET,
    PIPEDRIVE_REDIRECT_URI: PIPEDRIVE_REDIRECT,
    PIPEDRIVE_OAUTH_BASE_URL: pd.base,
    PIPEDRIVE_API_BASE_URL: pd.base,
    CRON_SECRET: CRM_CRON_SECRET,
  });
  resetEnvCache();
  return pd;
}

/** Start the fake Zoho server (accounts + API) and point the app's Zoho config at it. */
export async function startFakeZohoEnv(): Promise<FakeZoho> {
  const z = await new FakeZoho().start();
  Object.assign(process.env, {
    ZOHO_CLIENT_ID: FAKE_ZOHO_CLIENT_ID,
    ZOHO_CLIENT_SECRET: FAKE_ZOHO_CLIENT_SECRET,
    ZOHO_REDIRECT_URI: ZOHO_REDIRECT,
    ZOHO_TEST_BASE_URL: z.base,
    CRON_SECRET: CRM_CRON_SECRET,
  });
  resetEnvCache();
  return z;
}

export const ZOHO_TEST_SCOPES = [
  "ZohoCRM.coql.READ",
  "ZohoCRM.modules.accounts.READ",
  "ZohoCRM.modules.contacts.READ",
  "ZohoCRM.modules.deals.READ",
  "ZohoCRM.modules.events.READ",
  "ZohoCRM.modules.tasks.READ",
  "ZohoCRM.org.READ",
  "ZohoCRM.settings.fields.READ",
  "ZohoCRM.settings.layouts.READ",
  "ZohoCRM.settings.pipeline.READ",
  "ZohoCRM.users.READ",
];

/** Arrange a CONNECTED org-wide CRM integration (as if an admin had completed OAuth). */
async function connectFixture(
  provider: CrmProviderKey,
  admin: AuthContext,
  externalAccountId: string,
  scopes: string[],
  tokens: Record<string, unknown> & { expiresAt: number },
) {
  const db = ownerDb();
  const existing = await db.integration.findFirst({ where: { organizationId: admin.organizationId, provider, ownerUserId: null } });
  const row = existing ?? (await db.integration.create({ data: { organizationId: admin.organizationId, provider, status: "PENDING" } }));
  await db.integration.update({
    where: { id: row.id },
    data: {
      status: "CONNECTED",
      externalAccountId,
      connectedByUserId: admin.userId,
      scopes,
      encryptedCredentials: encryptCredentialsFor(admin.organizationId, row.id, tokens),
      tokenExpiresAt: new Date(tokens.expiresAt),
    },
  });
  return { integrationId: row.id, tokens };
}

export function connectPipedriveFixture(pd: FakePipedrive, admin: AuthContext, companyId = "5550001", opts: { expiresInSeconds?: number } = {}) {
  return connectFixture("PIPEDRIVE", admin, companyId, PIPEDRIVE_READ_SCOPES, pd.issueTokens(companyId, opts));
}

export function connectZohoFixture(z: FakeZoho, admin: AuthContext, opts: { expiresInSeconds?: number } = {}) {
  return connectFixture("ZOHO_CRM", admin, z.orgId, ZOHO_TEST_SCOPES, z.issueTokens(opts));
}
