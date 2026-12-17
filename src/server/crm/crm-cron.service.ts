import "server-only";

import { CRM_PROVIDER_META, type CrmProviderKey, isCrmProvider } from "@/domain/crm/providers";
import { log } from "@/lib/log";
import { contextFromIdentity } from "@/server/auth/resolve";
import { getAppDb } from "@/server/db/client";
import { runLeadHealthAfterSync } from "@/server/lead-health/lead-health.service";
import { runOpportunityHealthAfterSync } from "@/server/opportunity-health/opportunity-health.service";

import { getCrmConnector } from "./crm-connector";
import { syncCrm } from "./crm-sync.service";

export interface CrmCronSummary {
  candidates: number;
  succeeded: number;
  partial: number;
  failed: number;
  skipped: number;
  results: Array<{
    integrationId: string;
    provider: CrmProviderKey;
    outcome: "succeeded" | "partial" | "failed" | "skipped";
    dealsUpserted?: number;
    errorCode?: string;
    /** Post-sync Opportunity Health outcome (after a completed sync only). */
    health?: "succeeded" | "skipped" | "failed";
    healthErrorCode?: string;
    /** Post-sync Lead Health outcome (HubSpot only, after a completed sync). */
    leadHealth?: "succeeded" | "skipped" | "failed";
    leadHealthErrorCode?: string;
  }>;
}

/** Leave headroom below the route's maxDuration (300 s). */
const CRON_TOTAL_BUDGET_MS = 250_000;
const MIN_PER_ACCOUNT_MS = 15_000;

const errorCode = (err: unknown) => (err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "error");

/**
 * Sync due CRM integrations of every provider (HubSpot, Pipedrive, Zoho CRM)
 * sequentially and bounded, each under an ADMIN/OWNER identity of its
 * organization (re-verified membership), inside RLS, audited as SYSTEM. A
 * completed sync is followed by an Opportunity Health run (and, for HubSpot,
 * a Lead Health run). The per-integration
 * lease prevents overlap with manual syncs or the HubSpot-only cron.
 */
export async function runCrmCronSync(opts: { limit?: number; totalBudgetMs?: number } = {}): Promise<CrmCronSummary> {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  const deadline = Date.now() + (opts.totalBudgetMs ?? CRON_TOTAL_BUDGET_MS);
  const candidates = await getAppDb().$queryRaw<{ integration_id: string; organization_id: string; actor_user_id: string | null; provider: string }[]>`
    SELECT integration_id::text, organization_id::text, actor_user_id::text, provider FROM crm_sync_candidates(${limit}::int)`;

  const summary: CrmCronSummary = { candidates: candidates.length, succeeded: 0, partial: 0, failed: 0, skipped: 0, results: [] };
  for (const c of candidates) {
    if (!isCrmProvider(c.provider)) continue;
    const provider = c.provider;
    if (deadline - Date.now() < MIN_PER_ACCOUNT_MS) {
      summary.skipped++;
      summary.results.push({ integrationId: c.integration_id, provider, outcome: "skipped", errorCode: "cron_budget_exhausted" });
      continue;
    }
    const auth = c.actor_user_id ? await contextFromIdentity({ userId: c.actor_user_id, organizationId: c.organization_id }) : null;
    if (!auth) {
      summary.skipped++;
      summary.results.push({ integrationId: c.integration_id, provider, outcome: "skipped", errorCode: "no_admin" });
      continue;
    }
    try {
      const perRunCap = getCrmConnector(provider).syncBudgetSeconds() * 1000;
      const r = await syncCrm(auth, provider, { trigger: "cron", deadlineAt: Math.min(deadline, Date.now() + perRunCap) });
      const outcome = r.outcome === "completed" ? "succeeded" : "partial";
      summary[outcome]++;
      const entry: CrmCronSummary["results"][number] = { integrationId: c.integration_id, provider, outcome, dealsUpserted: r.dealsUpserted };
      if (r.outcome === "completed") {
        const health = await runOpportunityHealthAfterSync(auth, "cron");
        entry.health = health.status;
        if (health.status === "failed") entry.healthErrorCode = health.errorCode;
        if (provider === "HUBSPOT") {
          const leadHealth = await runLeadHealthAfterSync(auth, "hubspot_cron");
          entry.leadHealth = leadHealth.status;
          if (leadHealth.status === "failed") entry.leadHealthErrorCode = leadHealth.errorCode;
        }
      }
      summary.results.push(entry);
    } catch (err) {
      const code = errorCode(err);
      const outcome = code === "conflict" ? "skipped" : "failed";
      summary[outcome]++;
      summary.results.push({ integrationId: c.integration_id, provider, outcome, errorCode: code });
      log.warn(`${CRM_PROVIDER_META[provider].eventPrefix}.cron_sync_failed`, { integrationId: c.integration_id, errorCode: code });
    }
  }
  log.info("crm.cron_run", { candidates: summary.candidates, succeeded: summary.succeeded, partial: summary.partial, failed: summary.failed, skipped: summary.skipped });
  return summary;
}
