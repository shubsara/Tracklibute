import { safeReturnTo } from "@/lib/safe-return-to";
import { oauthTransactionCookie } from "@/server/auth/oauth-state";
import { authedRoute, redirect } from "@/server/http/route";
import { startGmailConnect } from "@/server/integrations/gmail/gmail-connection.service";

export const dynamic = "force-dynamic";

/**
 * Explicit, separate consent for Gmail access (MEMBER+). Read-only by default;
 * `?drafts=1` also asks for permission to save drafts (asked only when a rep
 * first clicks "Draft follow-up"). `returnTo` is a same-site path to come back to.
 */
export const GET = authedRoute(async ({ auth, request }) => {
  const params = new URL(request.url).searchParams;
  const withDrafts = params.get("drafts") === "1";
  const returnTo = params.has("returnTo") ? safeReturnTo(params.get("returnTo"), "") : "";
  const { url, transaction } = await startGmailConnect(auth, { withDrafts, returnTo: returnTo || undefined });
  return redirect(url, 302, [oauthTransactionCookie(transaction)]);
});
