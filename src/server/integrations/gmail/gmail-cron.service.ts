import "server-only";

import { getEnv } from "@/lib/env";
import { log } from "@/lib/log";
import { contextFromIdentity } from "@/server/auth/resolve";
import { getAppDb } from "@/server/db/client";
import { purgeExpiredEmailBodies } from "@/server/email/email-retention.service";
import { verifyBearerAgainst } from "@/server/http/cron-auth";
import { runLeadHealthAfterSync } from "@/server/lead-health/lead-health.service";

import { syncGmailMailbox } from "./gmail-sync.service";

/**
 * Gmail cron credentials: `Authorization: Bearer` with either
 * GMAIL_SYNC_CRON_SECRET or the shared CRON_SECRET, so one scheduler secret
 * can drive every internal cron endpoint. Constant-time, lengths hidden.
 */
export function verifyCronSecret(headers: Headers): void {
  const env = getEnv();
  verifyBearerAgainst(headers, [env.GMAIL_SYNC_CRON_SECRET, env.CRON_SECRET], "Gmail cron sync is not configured");
}

export interface CronRunSummary {
  candidates: number;
  /** Email bodies cleared by the retention purge in this run. */
  bodiesPurged: number;
  succeeded: number;
  partial: number;
  failed: number;
  skipped: number;
  results: Array<{
    integrationId: string;
    outcome: "succeeded" | "partial" | "failed" | "skipped";
    messagesUpserted?: number;
    errorCode?: string;
  }>;
}

/** Leave headroom below the route's maxDuration (300 s). */
const CRON_TOTAL_BUDGET_MS = 250_000;
const MIN_PER_MAILBOX_MS = 15_000;

/**
 * Process due mailboxes sequentially (bounded). Each sync runs under the
 * mailbox owner's re-verified membership, inside RLS, audited as SYSTEM.
 * No queue, no workers: the lease prevents overlap with manual syncs.
 */
export async function runGmailCronSync(opts: { limit?: number; totalBudgetMs?: number } = {}): Promise<CronRunSummary> {
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 50);
  // One wall-clock budget shared by all mailboxes in this invocation; each
  // sync may use what remains (capped by its own per-run budget). Mailboxes
  // not reached stay eligible for the next cron call.
  const deadline = Date.now() + (opts.totalBudgetMs ?? CRON_TOTAL_BUDGET_MS);
  const perRunCap = getEnv().GMAIL_SYNC_RUN_BUDGET_SECONDS * 1000;
  const candidates = await getAppDb().$queryRaw<{ integration_id: string; organization_id: string; owner_user_id: string }[]>`
    SELECT integration_id::text, organization_id::text, owner_user_id::text FROM gmail_sync_candidates(${limit}::int)`;

  // Retention runs first and on its own: a failed purge must not stop syncs,
  // and a slow sync must not starve the purge.
  let bodiesPurged = 0;
  try {
    bodiesPurged = await purgeExpiredEmailBodies();
  } catch (err) {
    log.warn("email.body_purge_failed", { errorName: err instanceof Error ? err.name : typeof err });
  }

  const summary: CronRunSummary = { candidates: candidates.length, bodiesPurged, succeeded: 0, partial: 0, failed: 0, skipped: 0, results: [] };
  for (const c of candidates) {
    if (deadline - Date.now() < MIN_PER_MAILBOX_MS) {
      summary.skipped++;
      summary.results.push({ integrationId: c.integration_id, outcome: "skipped", errorCode: "cron_budget_exhausted" });
      continue;
    }
    const auth = await contextFromIdentity({ userId: c.owner_user_id, organizationId: c.organization_id });
    if (!auth) {
      summary.skipped++;
      summary.results.push({ integrationId: c.integration_id, outcome: "skipped", errorCode: "no_membership" });
      continue;
    }
    try {
      const r = await syncGmailMailbox(auth, { trigger: "cron", deadlineAt: Math.min(deadline, Date.now() + perRunCap) });
      const outcome = r.outcome === "completed" ? "succeeded" : "partial";
      summary[outcome]++;
      summary.results.push({ integrationId: c.integration_id, outcome, messagesUpserted: r.messagesUpserted });
      if (r.outcome === "completed") await runLeadHealthAfterSync(auth, "gmail_sync");
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code: unknown }).code) : "error";
      const outcome = code === "conflict" ? "skipped" : "failed";
      summary[outcome === "skipped" ? "skipped" : "failed"]++;
      summary.results.push({ integrationId: c.integration_id, outcome, errorCode: code });
    }
  }
  log.info("gmail.cron_run", {
    candidates: summary.candidates,
    bodiesPurged: summary.bodiesPurged,
    succeeded: summary.succeeded,
    partial: summary.partial,
    failed: summary.failed,
    skipped: summary.skipped,
  });
  return summary;
}
