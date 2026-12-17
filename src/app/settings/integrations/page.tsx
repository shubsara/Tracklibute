import Link from "next/link";

import { hasRole } from "@/domain/auth/auth-context";
import { CRM_PROVIDER_META, CRM_PROVIDERS, type CrmProviderKey } from "@/domain/crm/providers";
import { requirePageAuth } from "@/server/auth/page-session";
import { getCrmStatus, type CrmStatusDTO } from "@/server/crm/crm-connection.service";
import { getGmailStatus } from "@/server/integrations/gmail/gmail-connection.service";

import { GmailActions } from "./gmail-actions";
import { CrmActions } from "./crm-actions";

export const dynamic = "force-dynamic";

const NOTICES: Record<string, string> = {
  connected: "Gmail connected. The first sync runs in the background.",
  consent_denied: "Gmail access was not granted.",
  invalid_state: "The Gmail connection request expired. Please try again.",
  connect_failed: "We couldn't connect Gmail. Please try again.",
  api_disabled: "Gmail couldn't be connected: the Gmail API is not enabled for this app's Google Cloud project. An administrator must enable it, then connect again.",
  insufficient_scope: "Gmail read access wasn't fully granted. Please connect again and allow read-only access.",
};

function crmNotices(name: string): Record<string, string> {
  return {
    connected: `${name} connected (read-only). The first sync runs in the background.`,
    synced: `${name} synced.`,
    consent_denied: `${name} access was not granted.`,
    invalid_state: `The ${name} connection request expired. Please try again.`,
    forbidden: `Only an admin can connect ${name}.`,
    permissions: `${name} didn't grant the required read-only permissions (or the app requests write access). Nothing was stored.`,
    app_config: `This ${name} app can't be used with Tracklibute. Nothing was stored.`,
    not_configured: `${name} rejected or is missing Tracklibute's app credentials. An operator must check the ${name} app configuration.`,
    conflict: `Another CRM is already connected. Disconnect it before connecting ${name}; Tracklibute reads one CRM per organization.`,
    connect_failed: `We couldn't connect ${name}. Please try again.`,
  };
}

const CRM_NOTICES: Record<CrmProviderKey, Record<string, string>> = {
  HUBSPOT: {
    ...crmNotices("HubSpot"),
    app_config: "This HubSpot app can't be used: it must be an account-level app issued for Tracklibute's client ID. Nothing was stored.",
  },
  PIPEDRIVE: crmNotices("Pipedrive"),
  ZOHO_CRM: crmNotices("Zoho CRM"),
};

const fmt = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

const RESPONSIBILITY_NOTICES: Record<string, string> = {
  installed: "Default responsibilities are installed.",
  health_failed: "Default responsibilities are installed, but the Opportunity Health run failed — see the CRM card for details.",
};

export default async function IntegrationsPage({
  searchParams,
}: {
  searchParams: Promise<{ gmail?: string; hubspot?: string; pipedrive?: string; zoho?: string; responsibilities?: string }>;
}) {
  const auth = await requirePageAuth();
  const [status, hubspot, pipedrive, zoho, params] = await Promise.all([
    getGmailStatus(auth),
    getCrmStatus(auth, "HUBSPOT"),
    getCrmStatus(auth, "PIPEDRIVE"),
    getCrmStatus(auth, "ZOHO_CRM"),
    searchParams,
  ]);
  const { gmail, responsibilities: respNotice } = params;
  const crms: Record<CrmProviderKey, CrmStatusDTO> = { HUBSPOT: hubspot, PIPEDRIVE: pipedrive, ZOHO_CRM: zoho };
  const crmNotice = CRM_PROVIDERS.map((p) => CRM_NOTICES[p][params[CRM_PROVIDER_META[p].slug] ?? ""]).find(Boolean);
  const canConnect = auth.role !== "VIEWER";
  const isAdmin = hasRole(auth, "ADMIN");

  return (
    <section className="space-y-6">
      <h1 className="text-2xl font-semibold">Integrations</h1>
      {gmail && NOTICES[gmail] && <p className="text-sm text-neutral-600">{NOTICES[gmail]}</p>}
      {crmNotice && <p className="text-sm text-neutral-600">{crmNotice}</p>}
      {respNotice && RESPONSIBILITY_NOTICES[respNotice] && <p className="text-sm text-neutral-600">{RESPONSIBILITY_NOTICES[respNotice]}</p>}

      {CRM_PROVIDERS.map((p) => (
        <CrmCard key={p} crm={crms[p]} isAdmin={isAdmin} />
      ))}

      <div className="space-y-3 rounded border p-4">
        <h2 className="font-medium">Gmail</h2>
        {status.status === "CONNECTED" ? (
          <>
            <p className="text-sm text-green-700">Connected</p>
            <dl className="grid grid-cols-[9rem_1fr] gap-y-1 text-sm">
              <dt className="text-neutral-500">Account</dt>
              <dd>{status.accountEmail}</dd>
              <dt className="text-neutral-500">Last sync</dt>
              <dd>
                {status.syncInProgress
                  ? "in progress…"
                  : status.initialSyncComplete
                    ? fmt(status.lastSyncedAt)
                    : status.backfillInProgress
                      ? "initial sync in progress (continues automatically)"
                      : "not started"}
              </dd>
              <dt className="text-neutral-500">Messages synced</dt>
              <dd>{status.messagesSynced}</dd>
              {status.lastError && (
                <>
                  <dt className="text-neutral-500">Last error</dt>
                  <dd className="text-amber-700">{status.lastError}</dd>
                </>
              )}
            </dl>
            <GmailActions connected />
          </>
        ) : status.status === "REAUTH_REQUIRED" ? (
          <>
            <p className="text-sm text-amber-700">Reconnection required</p>
            <a href="/api/integrations/gmail/connect" className="inline-block rounded border px-3 py-1 text-sm">
              Reconnect Gmail
            </a>
          </>
        ) : (
          <>
            <p className="text-sm text-neutral-500">Not connected</p>
            {canConnect ? (
              <a href="/api/integrations/gmail/connect" className="inline-block rounded border px-3 py-1 text-sm">
                Connect Gmail
              </a>
            ) : (
              <p className="text-xs text-neutral-500">Viewers cannot connect a mailbox.</p>
            )}
            <p className="text-xs text-neutral-500">Read-only access. Only you can see your synced email.</p>
          </>
        )}
      </div>
    </section>
  );
}

function CrmCard({ crm, isAdmin }: { crm: CrmStatusDTO; isAdmin: boolean }) {
  const meta = CRM_PROVIDER_META[crm.provider];
  const oh = crm.opportunityHealth;
  // One CRM per organization: hide the other CRMs' connect buttons while one is active.
  if (crm.status === "NOT_CONNECTED" && crm.activeCrm && crm.activeCrm !== crm.provider) {
    return (
      <div className="space-y-1 rounded border p-4">
        <h2 className="font-medium">{meta.displayName}</h2>
        <p className="text-xs text-neutral-500">
          Tracklibute reads one CRM per organization. Disconnect {CRM_PROVIDER_META[crm.activeCrm].displayName} to connect {meta.displayName}.
        </p>
      </div>
    );
  }
  return (
  <div className="space-y-3 rounded border p-4">
    <h2 className="font-medium">{meta.displayName}</h2>
    {crm.status === "CONNECTED" ? (
      <>
        <p className="text-sm text-green-700">Connected · read-only</p>
        <dl className="grid grid-cols-[9rem_1fr] gap-y-1 text-sm">
          <dt className="text-neutral-500">{meta.accountLabel}</dt>
          <dd>{crm.accountId}</dd>
          <dt className="text-neutral-500">Last sync</dt>
          <dd>{crm.syncInProgress ? "in progress…" : fmt(crm.lastSyncedAt)}</dd>
          <dt className="text-neutral-500">Open deals</dt>
          <dd>
            {crm.openDeals} of {crm.deals}
            {crm.unknownStatusDeals > 0 && ` (${crm.unknownStatusDeals} with unknown open/closed status)`}
          </dd>
          {crm.pipelineMetadataStatus === "UNAVAILABLE" && (
            <>
              <dt className="text-neutral-500">Pipelines</dt>
              <dd className="text-amber-700">
                {meta.displayName} pipeline stages couldn&apos;t be read ({crm.pipelineMetadataError ?? "unknown reason"}). Deals still sync;
                deals whose open/closed status can&apos;t be determined are left out of Opportunity Health.
              </dd>
            </>
          )}
          <dt className="text-neutral-500">Owners</dt>
          <dd>
            {crm.owners} ({crm.unmappedOwners} not mapped) · <Link href="/settings/crm-owners" className="underline">mapping</Link>
          </dd>
          {crm.lastError && (
            <>
              <dt className="text-neutral-500">Last error</dt>
              <dd className="text-amber-700">{crm.lastError}</dd>
            </>
          )}
        </dl>
        <div className="space-y-2 border-t pt-3 text-sm">
          <p className="font-medium">Opportunity Health</p>
          {!oh.installed ? (
            <p className="text-amber-700">Not installed — deals can&apos;t be evaluated until it is.</p>
          ) : oh.responsibilityStatus !== "ACTIVE" ? (
            <p className="text-amber-700">Installed but {oh.responsibilityStatus?.toLowerCase()}.</p>
          ) : (
            <p className="text-neutral-600">
              {oh.lastRun
                ? `Last run ${oh.lastRun.status.toLowerCase()}${oh.lastRun.finishedAt ? ` at ${fmt(oh.lastRun.finishedAt)}` : ""}${
                    oh.lastRun.dealsEvaluated !== null ? ` · ${oh.lastRun.dealsEvaluated} deals evaluated` : ""
                  }${oh.lastRun.error ? ` (${oh.lastRun.error})` : ""}`
                : "Not run yet."}
            </p>
          )}
          {oh.lastFailure && (
            <p className="text-amber-700">
              Last automatic run failed ({fmt(oh.lastFailure.at)}): {oh.lastFailure.message}
            </p>
          )}
          {isAdmin && (
            <div className="flex flex-wrap gap-2">
              {!oh.installed && (
                <form method="post" action="/api/responsibilities/system">
                  <input type="hidden" name="runOpportunityHealth" value="true" />
                  <button type="submit" className="rounded border px-3 py-1">
                    Install default responsibilities &amp; run Opportunity Health
                  </button>
                </form>
              )}
              {oh.installed && oh.responsibilityId && oh.responsibilityStatus === "ACTIVE" && (
                <form method="post" action={`/api/responsibilities/${oh.responsibilityId}/run`}>
                  <button type="submit" className="rounded border px-3 py-1">
                    Run Opportunity Health now
                  </button>
                </form>
              )}
            </div>
          )}
        </div>
        {isAdmin && <CrmActions slug={meta.slug} displayName={meta.displayName} />}
      </>
    ) : crm.status === "REAUTH_REQUIRED" ? (
      <>
        <p className="text-sm text-amber-700">Reconnection required</p>
        {isAdmin && (
          <a href={`/api/integrations/${meta.slug}/connect`} className="inline-block rounded border px-3 py-1 text-sm">
            Reconnect {meta.displayName}
          </a>
        )}
      </>
    ) : (
      <>
        <p className="text-sm text-neutral-500">Not connected</p>
        {isAdmin ? (
          <a href={`/api/integrations/${meta.slug}/connect`} className="inline-block rounded border px-3 py-1 text-sm">
            Connect {meta.displayName}
          </a>
        ) : (
          <p className="text-xs text-neutral-500">An admin connects {meta.displayName} for the whole organization.</p>
        )}
        <p className="text-xs text-neutral-500">Read-only: Tracklibute never writes to your CRM.</p>
      </>
    )}
  </div>
  );
}
