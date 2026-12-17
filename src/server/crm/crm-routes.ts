import { after } from "next/server";

import { hasRole } from "@/domain/auth/auth-context";
import { CRM_PROVIDER_META, type CrmProviderKey } from "@/domain/crm/providers";
import { CrmError } from "@/domain/crm/types";
import { AppError, ConflictError } from "@/lib/errors";
import { log } from "@/lib/log";
import { clearOAuthTransactionCookie, oauthTransactionCookie, readOAuthTransaction } from "@/server/auth/oauth-state";
import { getAuthContext } from "@/server/auth/resolve";
import { completeCrmConnect, disconnectCrm, getCrmStatus, startCrmConnect } from "@/server/crm/crm-connection.service";
import { getCrmConnector } from "@/server/crm/crm-connector";
import { syncCrm } from "@/server/crm/crm-sync.service";
import { authedRoute, isFormRequest, json, redirect } from "@/server/http/route";
import { runOpportunityHealthAfterSync } from "@/server/opportunity-health/opportunity-health.service";

/**
 * Route handlers shared by the non-HubSpot CRM plug-ins (Pipedrive, Zoho CRM).
 * HubSpot keeps its own route files so its public behaviour stays unchanged.
 * Every handler is read-only towards the CRM.
 */
const SETTINGS = "/settings/integrations";

function runAfterResponse(eventPrefix: string, task: () => Promise<unknown>): void {
  try {
    after(() =>
      task().catch((err: unknown) => {
        log.warn(`${eventPrefix}.initial_sync_failed`, { errorName: err instanceof Error ? err.name : typeof err });
      }),
    );
  } catch {
    log.info(`${eventPrefix}.initial_sync_deferred`, {});
  }
}

export function crmStatusRoutes(provider: CrmProviderKey) {
  return {
    GET: authedRoute(async ({ auth }) => json({ data: await getCrmStatus(auth, provider) })),
    DELETE: authedRoute(
      async ({ auth, request }) => {
        await disconnectCrm(auth, provider);
        return isFormRequest(request) ? redirect(SETTINGS) : json({ ok: true });
      },
      { minRole: "ADMIN" },
    ),
  };
}

export function crmConnectRoute(provider: CrmProviderKey) {
  return authedRoute(
    async ({ auth }) => {
      const { url, transaction } = await startCrmConnect(auth, provider);
      return redirect(url, 302, [oauthTransactionCookie(transaction)]);
    },
    { minRole: "ADMIN" },
  );
}

export function crmConnectOutcome(err: unknown): string {
  if (err instanceof ConflictError) return "conflict";
  if (err instanceof AppError && err.code === "validation_failed") return "permissions";
  if (err instanceof AppError && err.code === "policy_violation") return "app_config";
  if (err instanceof AppError && err.code === "service_unavailable") return "not_configured";
  return "connect_failed";
}

export function crmCallbackRoute(provider: CrmProviderKey) {
  const meta = CRM_PROVIDER_META[provider];
  const purpose = getCrmConnector(provider).oauthPurpose;
  const key = meta.slug;
  return async function GET(request: Request): Promise<Response> {
    const clearTx = clearOAuthTransactionCookie(purpose);
    const auth = await getAuthContext(request.headers);
    if (!auth) return redirect("/login?error=session_required", 303, [clearTx]);
    if (!hasRole(auth, "ADMIN")) return redirect(`${SETTINGS}?${key}=forbidden`, 303, [clearTx]);

    const params = new URL(request.url).searchParams;
    const transaction = readOAuthTransaction(request.headers, purpose);
    if (!transaction || params.get("state") !== transaction.state) {
      log.warn(`${meta.eventPrefix}.connect_failed`, { organizationId: auth.organizationId, reason: "invalid_state" });
      return redirect(`${SETTINGS}?${key}=invalid_state`, 303, [clearTx]);
    }
    if (params.has("error")) return redirect(`${SETTINGS}?${key}=consent_denied`, 303, [clearTx]);
    try {
      const result = await completeCrmConnect(auth, provider, request.url, transaction);
      if (result.isFirstConnection) {
        runAfterResponse(meta.eventPrefix, async () => {
          const r = await syncCrm(auth, provider, { trigger: "connect" });
          if (r.outcome === "completed") await runOpportunityHealthAfterSync(auth, "connect");
        });
      }
      return redirect(`${SETTINGS}?${key}=connected`, 303, [clearTx]);
    } catch (err) {
      const reason = err instanceof AppError ? err.code : err instanceof CrmError ? err.kind : "error";
      log.warn(`${meta.eventPrefix}.connect_failed`, {
        organizationId: auth.organizationId,
        reason,
        errorName: err instanceof Error ? err.name : typeof err,
      });
      return redirect(`${SETTINGS}?${key}=${crmConnectOutcome(err)}`, 303, [clearTx]);
    }
  };
}

export function crmSyncRoute(provider: CrmProviderKey) {
  const key = CRM_PROVIDER_META[provider].slug;
  return authedRoute(
    async ({ auth, request }) => {
      const result = await syncCrm(auth, provider, { trigger: "manual" });
      if (result.outcome === "completed") {
        try {
          after(() => runOpportunityHealthAfterSync(auth, "manual"));
        } catch {
          log.info("opportunity_health.deferred", {});
        }
      }
      if (isFormRequest(request)) return redirect(`${SETTINGS}?${key}=synced`);
      return json({ data: result });
    },
    { minRole: "ADMIN" },
  );
}
