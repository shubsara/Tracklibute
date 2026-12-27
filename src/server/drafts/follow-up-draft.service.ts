import "server-only";

import { z } from "zod";

import { type AuthContext, requireRole } from "@/domain/auth/auth-context";
import { replySubject } from "@/domain/email/draft-mime";
import { buildFollowUpPrompt, cleanDraftText, FOLLOW_UP_SYSTEM_PROMPT, type FollowUpEmail } from "@/domain/drafts/follow-up-prompt";
import { leadHealthEvidenceSchema } from "@/domain/lead-health/evidence";
import { opportunityHealthEvidenceSchema } from "@/domain/opportunity-health/evidence";
import { describeReason, formatMoney, type TodayKind, type TodayReason } from "@/domain/today/today";
import {
  DraftPermissionRequiredError,
  NotFoundError,
  PolicyViolationError,
  ServiceUnavailableError,
  UpstreamServiceError,
  ValidationError,
} from "@/lib/errors";
import { log } from "@/lib/log";
import { executeAction, proposeAction } from "@/server/actions/actions.service";
import { defaultActionHandlers } from "@/server/actions/handlers";
import { AiProviderError, getAiProvider } from "@/server/ai";
import { recordAudit } from "@/server/audit/audit-log";
import { withOrgScope } from "@/server/db/org-scope";
import { canCreateDrafts } from "@/server/integrations/gmail/gmail.oauth";

import { draftContentSha256 } from "./draft-content";
import { createGmailDraftHandler } from "./gmail-draft.executor";

/**
 * Follow-up drafts. Two steps, both started by the rep:
 *  1. generate: write a draft from the flag reason, the deal or lead facts and
 *     the last 3 emails in the rep's OWN mailbox. Nothing is stored.
 *  2. save: the rep's edited text becomes a Gmail draft in the same thread,
 *     through the action pipeline (gmail.create_draft). Tracklibute never sends.
 */

export interface FollowUpDraftDTO {
  to: string[];
  subject: string;
  bodyText: string;
  /** Gmail thread the draft replies in, or null for a new email. */
  threadId: string | null;
  basedOnEmails: number;
  /** The rep has already allowed drafts in Gmail. */
  canSave: boolean;
}

export interface SavedDraftDTO {
  gmailDraftId: string;
  inThread: boolean;
  savedAt: string;
}

const EMAILS_FOR_CONTEXT = 3;
const MAX_OUTPUT_TOKENS = 4_000;

const personName = (p: { firstName: string | null; lastName: string | null }) =>
  [p.firstName, p.lastName].filter(Boolean).join(" ") || null;

interface StoredHeaders {
  replyTo?: Array<{ email?: string }>;
}

export async function generateFollowUpDraft(
  auth: AuthContext,
  recommendationId: string,
  opts: { now?: Date } = {},
): Promise<FollowUpDraftDTO> {
  requireRole(auth, "MEMBER");
  const provider = getAiProvider();
  if (!provider) throw new ServiceUnavailableError("AI drafting isn't set up yet.");

  const ctx = await withOrgScope(auth, async (tx) => {
    const rec = await tx.recommendation.findFirst({
      where: { id: recommendationId, organizationId: auth.organizationId },
      include: { deal: { include: { contacts: { include: { contact: true } } } } },
    });
    if (!rec) throw new NotFoundError("Follow-up not found");

    let kind: TodayKind = "other";
    let name = rec.title;
    let reasons: TodayReason[] = [];
    let contacts: Array<{ email: string | null; firstName: string | null; lastName: string | null }> = [];
    if (rec.deal) {
      kind = "deal";
      name = rec.deal.name;
      const ev = opportunityHealthEvidenceSchema.safeParse(rec.evidence);
      if (ev.success) reasons = ev.data.reasons;
      contacts = rec.deal.contacts.map((c) => c.contact).filter((c) => !c.archivedAt);
    } else {
      const ev = leadHealthEvidenceSchema.safeParse(rec.evidence);
      if (ev.success) {
        kind = "lead";
        reasons = ev.data.reasons;
        const c = await tx.crmContact.findFirst({ where: { organizationId: auth.organizationId, id: ev.data.contact.id } });
        if (c) {
          contacts = [c];
          name = personName(c) ?? c.email ?? rec.title;
        }
      }
    }
    const contactEmails = [...new Set(contacts.map((c) => c.email?.toLowerCase()).filter((e): e is string => !!e))];

    const [user, gmail] = await Promise.all([
      tx.user.findUnique({ where: { id: auth.userId }, select: { name: true } }),
      tx.integration.findFirst({
        where: { organizationId: auth.organizationId, provider: "GMAIL", ownerUserId: auth.userId },
        select: { id: true, status: true, scopes: true, externalAccountId: true },
      }),
    ]);

    // Owner-private mail: only the caller's own mailbox, filtered explicitly as well as by RLS.
    let messages: Array<{
      externalThreadId: string;
      direction: "INBOUND" | "OUTBOUND" | "UNKNOWN";
      fromEmail: string | null;
      fromName: string | null;
      subject: string | null;
      bodyText: string | null;
      snippet: string | null;
      sentAt: Date | null;
      receivedAt: Date;
      headers: unknown;
      recipients: Array<{ kind: string; email: string }>;
    }> = [];
    if (gmail && contactEmails.length) {
      const scope = { organizationId: auth.organizationId, mailboxUserId: auth.userId, integrationId: gmail.id };
      const latest = await tx.emailMessage.findFirst({
        where: {
          ...scope,
          OR: [{ fromEmail: { in: contactEmails } }, { recipients: { some: { email: { in: contactEmails } } } }],
        },
        orderBy: { receivedAt: "desc" },
        select: { externalThreadId: true },
      });
      if (latest) {
        messages = await tx.emailMessage.findMany({
          where: { ...scope, externalThreadId: latest.externalThreadId },
          orderBy: { receivedAt: "desc" },
          take: EMAILS_FOR_CONTEXT,
          select: {
            externalThreadId: true,
            direction: true,
            fromEmail: true,
            fromName: true,
            subject: true,
            bodyText: true,
            snippet: true,
            sentAt: true,
            receivedAt: true,
            headers: true,
            recipients: { select: { kind: true, email: true } },
          },
        });
      }
    }
    return {
      kind,
      name,
      reasons,
      contacts,
      contactEmails,
      amount: rec.deal?.amount ? formatMoney(Number(rec.deal.amount.toString()), rec.deal.currency) : null,
      repName: user?.name ?? null,
      gmail,
      messages,
    };
  });

  const own = ctx.gmail?.externalAccountId?.toLowerCase() ?? null;
  const newest = ctx.messages[0];
  const notMe = (e: string | null | undefined): e is string => !!e && e.toLowerCase() !== own;
  let to: string[] = [];
  if (newest?.direction === "INBOUND") {
    const replyTo = ((newest.headers ?? {}) as StoredHeaders).replyTo?.map((r) => r.email?.toLowerCase()).filter(notMe) ?? [];
    to = replyTo.length ? replyTo : [newest.fromEmail].filter(notMe);
  } else if (newest) {
    to = newest.recipients.filter((r) => r.kind === "TO").map((r) => r.email).filter(notMe);
  }
  if (to.length === 0) to = ctx.contactEmails.slice(0, 3);
  to = [...new Set(to.map((e) => e.toLowerCase()))].slice(0, 20);
  if (to.length === 0) throw new ValidationError("There's no email address for this contact yet, so a draft can't be addressed.");

  const emails: FollowUpEmail[] = [...ctx.messages].reverse().map((m) => ({
    direction: m.direction,
    fromName: m.fromName,
    fromEmail: m.fromEmail,
    sentAt: (m.sentAt ?? m.receivedAt).toISOString(),
    subject: m.subject,
    text: m.bodyText ?? m.snippet ?? "",
  }));
  const threadId = newest?.externalThreadId ?? null;
  const subject = newest ? replySubject(newest.subject, ctx.name) : `Following up: ${ctx.name}`;

  let result;
  try {
    result = await provider.complete({
      purpose: "follow_up_draft",
      system: FOLLOW_UP_SYSTEM_PROMPT,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      prompt: buildFollowUpPrompt({
        repName: ctx.repName,
        kind: ctx.kind,
        subjectName: ctx.name,
        amount: ctx.amount,
        contactNames: ctx.contacts.map(personName).filter((n): n is string => !!n),
        reasons: ctx.reasons.map((r) => describeReason(ctx.kind, r)),
        emails,
        today: (opts.now ?? new Date()).toISOString().slice(0, 10),
      }),
    });
  } catch (err) {
    if (err instanceof AiProviderError) throw new UpstreamServiceError(err.message);
    throw err;
  }
  const bodyText = cleanDraftText(result.text);
  if (result.stopReason === "refused" || !bodyText) {
    throw new UpstreamServiceError("The AI couldn't write a draft for this one. Please write it yourself or try again.");
  }

  await withOrgScope(auth, (tx) =>
    recordAudit(tx, auth, {
      event: "draft.generated",
      entityType: "recommendation",
      entityId: recommendationId,
      // Counts and model only: no email text, no draft text.
      metadata: {
        provider: result.provider,
        model: result.model,
        emailsUsed: emails.length,
        inThread: threadId !== null,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        stopReason: result.stopReason,
      },
    }),
  );
  log.info("draft.generated", { organizationId: auth.organizationId, provider: result.provider, emailsUsed: emails.length });

  return {
    to,
    subject,
    bodyText,
    threadId,
    basedOnEmails: emails.length,
    canSave: ctx.gmail?.status === "CONNECTED" && canCreateDrafts(ctx.gmail.scopes),
  };
}

const saveInputSchema = z
  .object({
    to: z.array(z.email().max(320)).min(1).max(20),
    subject: z.string().trim().min(1).max(300),
    bodyText: z.string().trim().min(1).max(20_000),
    threadId: z.string().max(200).nullish(),
  })
  .strict();

export type SaveDraftInput = z.input<typeof saveInputSchema>;

export async function saveFollowUpDraft(
  auth: AuthContext,
  recommendationId: string,
  input: unknown,
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<SavedDraftDTO> {
  requireRole(auth, "MEMBER");
  const parsed = saveInputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Check the draft's recipients, subject and text.", parsed.error.issues.map((i) => i.message));
  const draft = parsed.data;

  // Ask for permission before anything is recorded.
  const gmail = await withOrgScope(auth, (tx) =>
    tx.integration.findFirst({
      where: { organizationId: auth.organizationId, provider: "GMAIL", ownerUserId: auth.userId },
      select: { status: true, scopes: true },
    }),
  );
  if (!gmail || gmail.status !== "CONNECTED") throw new PolicyViolationError("Connect your Gmail before saving drafts");
  if (!canCreateDrafts(gmail.scopes)) throw new DraftPermissionRequiredError();

  const content = { subject: draft.subject, bodyText: draft.bodyText };
  const action = await proposeAction(auth, {
    actionType: "gmail.create_draft",
    payload: {
      to: draft.to.map((e) => e.toLowerCase()),
      contentSha256: draftContentSha256(content),
      ...(draft.threadId ? { threadId: draft.threadId } : {}),
    },
    recommendationId,
    source: "AI",
  });
  const done = await executeAction(auth, action.id, {
    ...defaultActionHandlers,
    "gmail.create_draft": createGmailDraftHandler(content, opts),
  });
  if (done.status !== "EXECUTED") {
    throw new UpstreamServiceError(done.error ?? "Gmail did not save the draft. Please try again.");
  }
  const result = (done.result ?? {}) as { gmailDraftId?: string; inThread?: boolean };
  return {
    gmailDraftId: result.gmailDraftId ?? "",
    inThread: result.inThread === true,
    savedAt: (done.executedAt ?? new Date()).toISOString(),
  };
}
