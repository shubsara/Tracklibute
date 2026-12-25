import { after } from "next/server";

import { log } from "@/lib/log";
import { safeReturnTo } from "@/lib/safe-return-to";
import { MailboxError } from "@/domain/email/types";
import { AppError } from "@/lib/errors";
import { classifyOAuthError } from "@/server/auth/google-oidc";
import { clearOAuthTransactionCookie, readOAuthTransaction } from "@/server/auth/oauth-state";
import { getAuthContext } from "@/server/auth/resolve";
import { redirect } from "@/server/http/route";
import { completeGmailConnect } from "@/server/integrations/gmail/gmail-connection.service";
import { syncGmailMailbox } from "@/server/integrations/gmail/gmail-sync.service";

export const dynamic = "force-dynamic";
// The initial sync runs in `after()` within this route's duration; it is
// time-boxed (GMAIL_SYNC_RUN_BUDGET_SECONDS) and resumes on later runs.
export const maxDuration = 300;

const SETTINGS = "/settings/integrations";

/** Where to send the browser after the callback, with a `gmail=` or `drafts=` outcome. */
function outcomeUrl(transaction: { withDrafts?: boolean; returnTo?: string } | null, outcome: string): string {
  if (!transaction?.withDrafts) return `${SETTINGS}?gmail=${outcome}`;
  const base = safeReturnTo(transaction.returnTo, "/");
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}drafts=${outcome === "connected" ? "enabled" : outcome}`;
}

/**
 * Schedule the initial sync after the response is sent. Outside a Next.js
 * request scope (e.g. tests) `after` is unavailable; the initial sync is then
 * left to the next cron run or "Sync now".
 */
function runAfterResponse(task: () => Promise<unknown>): void {
  try {
    after(() => task().catch(() => undefined));
  } catch {
    log.info("gmail.initial_sync_deferred", {});
  }
}

/**
 * Google redirects here after Gmail consent. Requires an authenticated
 * session; organization + mailbox owner come from that session and must match
 * the signed transaction. Query-string identifiers are never trusted.
 */
export async function GET(request: Request): Promise<Response> {
  const clearTx = clearOAuthTransactionCookie("gmail");
  const auth = await getAuthContext(request.headers);
  if (!auth) return redirect("/login?error=session_required", 303, [clearTx]);

  const transaction = readOAuthTransaction(request.headers, "gmail");
  if (!transaction) {
    log.warn("gmail.connect_failed", { organizationId: auth.organizationId, reason: "invalid_state" });
    return redirect(`${SETTINGS}?gmail=invalid_state`, 303, [clearTx]);
  }
  if (new URL(request.url).searchParams.has("error")) {
    return redirect(outcomeUrl(transaction, "consent_denied"), 303, [clearTx]);
  }
  try {
    const result = await completeGmailConnect(auth, request.url, transaction);
    if (result.isFirstConnection) runAfterResponse(() => syncGmailMailbox(auth, { trigger: "connect" }));
    return redirect(outcomeUrl(transaction, "connected"), 303, [clearTx]);
  } catch (err) {
    const reason = err instanceof AppError ? err.code : classifyOAuthError(err);
    const diagnostics = err instanceof MailboxError ? err.diagnostics : {};
    log.warn("gmail.connect_failed", { organizationId: auth.organizationId, mailboxUserId: auth.userId, reason, ...diagnostics });
    // Specific, actionable outcomes; nothing was stored for a failed connect.
    const outcome =
      err instanceof MailboxError && err.kind === "provider_misconfigured"
        ? "api_disabled"
        : err instanceof MailboxError &&
            err.kind === "authorization_revoked" &&
            (diagnostics.providerReason === "insufficientPermissions" ||
              diagnostics.providerReason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")
          ? "insufficient_scope"
          : "connect_failed";
    return redirect(outcomeUrl(transaction, outcome), 303, [clearTx]);
  }
}
