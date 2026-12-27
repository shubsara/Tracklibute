import "server-only";

import { buildDraftMime, toGmailRaw } from "@/domain/email/draft-mime";
import { DraftPermissionRequiredError, PolicyViolationError, UpstreamServiceError } from "@/lib/errors";
import { log } from "@/lib/log";
import type { ActionHandler } from "@/server/actions/handlers";
import { withOrgScope } from "@/server/db/org-scope";
import { createGmailUserClient, translateGmailErrors } from "@/server/integrations/gmail/gmail.adapter";
import { canCreateDrafts } from "@/server/integrations/gmail/gmail.oauth";
import { MailboxAuthorizationRevokedError, MailboxError } from "@/domain/email/types";

import { draftContentSha256 } from "./draft-content";

export interface DraftContent {
  subject: string;
  bodyText: string;
}

interface StoredHeaders {
  messageIdHeader?: string | null;
  references?: string[];
}

/**
 * Executor for gmail.create_draft. Built per request with the draft text held
 * in memory: the stored proposal carries only recipients, the Gmail thread and
 * a hash, so a proposal can never be executed later without the rep's text.
 * Only the caller's OWN mailbox is used. Calls drafts.create and nothing else.
 */
export function createGmailDraftHandler(
  content: DraftContent,
  opts: { fetchImpl?: typeof fetch } = {},
): ActionHandler<"gmail.create_draft"> {
  return async ({ auth, payload }) => {
    if (draftContentSha256(content) !== payload.contentSha256) {
      throw new PolicyViolationError("Draft text does not match the approved proposal");
    }

    const { integration, reply } = await withOrgScope(auth, async (tx) => {
      const integration = await tx.integration.findFirst({
        where: { organizationId: auth.organizationId, provider: "GMAIL", ownerUserId: auth.userId },
        select: { id: true, status: true, scopes: true },
      });
      // The newest message of the thread in the rep's own mailbox: what the draft answers.
      const reply =
        integration && payload.threadId
          ? await tx.emailMessage.findFirst({
              where: {
                organizationId: auth.organizationId,
                mailboxUserId: auth.userId,
                integrationId: integration.id,
                externalThreadId: payload.threadId,
              },
              orderBy: { receivedAt: "desc" },
              select: { headers: true },
            })
          : null;
      return { integration, reply };
    });

    if (!integration || integration.status !== "CONNECTED") {
      throw new PolicyViolationError("Connect your Gmail before saving drafts");
    }
    if (!canCreateDrafts(integration.scopes)) throw new DraftPermissionRequiredError();

    const headers = (reply?.headers ?? {}) as StoredHeaders;
    const raw = toGmailRaw(
      buildDraftMime({
        to: payload.to,
        subject: content.subject,
        bodyText: content.bodyText,
        inReplyTo: headers.messageIdHeader ?? null,
        references: Array.isArray(headers.references) ? headers.references : [],
      }),
    );

    const client = createGmailUserClient(auth, integration.id, opts);
    try {
      const created = await translateGmailErrors(() =>
        client.createDraft({ raw, ...(payload.threadId && reply ? { threadId: payload.threadId } : {}) }),
      );
      log.info("gmail.draft_created", { organizationId: auth.organizationId, mailboxUserId: auth.userId, integrationId: integration.id });
      return {
        gmailDraftId: created.id,
        threadId: created.message?.threadId ?? null,
        inThread: Boolean(payload.threadId && reply),
      };
    } catch (err) {
      if (err instanceof MailboxAuthorizationRevokedError) {
        const reason = err.diagnostics.providerReason;
        // Google says the token lacks the compose scope (e.g. removed in Google account settings).
        if (reason === "insufficientPermissions" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") throw new DraftPermissionRequiredError();
        throw new PolicyViolationError("Your Gmail connection has expired. Reconnect Gmail in Settings and try again.");
      }
      if (err instanceof MailboxError) throw new UpstreamServiceError("Gmail did not save the draft. Please try again.");
      throw err;
    }
  };
}
