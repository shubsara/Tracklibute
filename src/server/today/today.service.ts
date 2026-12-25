import "server-only";

import type { Prisma } from "@/generated/prisma/client";
import type { AuthContext } from "@/domain/auth/auth-context";
import { leadHealthEvidenceSchema } from "@/domain/lead-health/evidence";
import { opportunityHealthEvidenceSchema } from "@/domain/opportunity-health/evidence";
import {
  buildTimeline,
  compareTodayItems,
  describeReason,
  filterTodayItems,
  hubspotRecordUrl,
  startOfDayInZone,
  type TodayFilter,
  type TodayItem,
  type TodayKind,
  type TodayReason,
  toneForSeverity,
} from "@/domain/today/today";
import { withOrgScope } from "@/server/db/org-scope";

/**
 * Today queue: the follow-ups that need someone today, built from OPEN
 * recommendations (deals from Opportunity Health, leads from Lead Health).
 * Read-only. Metadata only: names, amounts, dates and reason codes — never
 * email content.
 */
export interface TodayOptions {
  /** Only deals and leads whose CRM owner is mapped to the caller. */
  mine?: boolean;
  filter?: TodayFilter;
  now?: Date;
  /** IANA zone used for "done today". */
  timeZone?: string;
}

export interface TodayDTO {
  items: TodayItem[];
  counts: { all: number; leads: number; deals: number; atRisk: number; needsAttention: number; doneToday: number };
}

const personName = (p: { firstName: string | null; lastName: string | null }) =>
  [p.firstName, p.lastName].filter(Boolean).join(" ") || null;

const CRM_LABEL: Record<string, string> = { HUBSPOT: "HubSpot", PIPEDRIVE: "Pipedrive", ZOHO: "Zoho" };

type RecRow = Prisma.RecommendationGetPayload<{ include: { deal: true } }>;

interface SubjectRef {
  provider?: string;
  kind?: string;
  externalId?: string;
}

function subjectOf(rec: { subjectRef: Prisma.JsonValue; dealId: string | null }): { kind: TodayKind; ref: SubjectRef } {
  const ref = (rec.subjectRef && typeof rec.subjectRef === "object" && !Array.isArray(rec.subjectRef) ? rec.subjectRef : {}) as SubjectRef;
  const kind: TodayKind = rec.dealId || ref.kind === "deal" ? "deal" : ref.kind === "contact" ? "lead" : "other";
  return { kind, ref };
}

function contactIdOf(evidence: Prisma.JsonValue): string | null {
  const parsed = leadHealthEvidenceSchema.safeParse(evidence);
  return parsed.success ? parsed.data.contact.id : null;
}

async function myOwnerKeys(tx: Prisma.TransactionClient, auth: AuthContext): Promise<Set<string>> {
  const rows = await tx.crmOwnerMapping.findMany({
    where: { organizationId: auth.organizationId, userId: auth.userId },
    select: { crmOwner: { select: { integrationId: true, externalId: true } } },
  });
  return new Set(rows.map((r) => `${r.crmOwner.integrationId}:${r.crmOwner.externalId}`));
}

export async function getToday(auth: AuthContext, opts: TodayOptions = {}): Promise<TodayDTO> {
  const now = opts.now ?? new Date();
  const dayStart = startOfDayInZone(now, opts.timeZone ?? "UTC");
  return withOrgScope(auth, async (tx) => {
    const [open, done] = await Promise.all([
      tx.recommendation.findMany({
        where: { organizationId: auth.organizationId, status: "OPEN" },
        include: { deal: true },
        orderBy: [{ severity: "desc" }, { createdAt: "desc" }],
        take: 300,
      }),
      tx.recommendation.findMany({
        where: {
          organizationId: auth.organizationId,
          OR: [
            { status: "ACCEPTED", updatedAt: { gte: dayStart } },
            { status: "RESOLVED", resolvedAt: { gte: dayStart } },
          ],
        },
        include: { deal: true },
        take: 500,
      }),
    ]);

    const contactIds = [...new Set([...open, ...done].map((r) => (r.dealId ? null : contactIdOf(r.evidence))).filter((v): v is string => !!v))];
    const integrationIds = new Set<string>();
    const contacts = contactIds.length
      ? await tx.crmContact.findMany({ where: { organizationId: auth.organizationId, id: { in: contactIds } } })
      : [];
    const contactBy = new Map(contacts.map((c) => [c.id, c]));
    for (const r of [...open, ...done]) if (r.deal) integrationIds.add(r.deal.integrationId);
    for (const c of contacts) integrationIds.add(c.integrationId);

    const [owners, integrations, mine] = await Promise.all([
      integrationIds.size
        ? tx.crmOwner.findMany({ where: { organizationId: auth.organizationId, integrationId: { in: [...integrationIds] } } })
        : Promise.resolve([]),
      integrationIds.size
        ? tx.integration.findMany({
            where: { organizationId: auth.organizationId, id: { in: [...integrationIds] } },
            select: { id: true, provider: true, externalAccountId: true },
          })
        : Promise.resolve([]),
      opts.mine ? myOwnerKeys(tx, auth) : Promise.resolve(null),
    ]);
    const ownerBy = new Map(owners.map((o) => [`${o.integrationId}:${o.externalId}`, o]));
    const integrationBy = new Map(integrations.map((i) => [i.id, i]));

    const ownerKeyOf = (r: RecRow): string | null => {
      if (r.deal) return r.deal.ownerExternalId ? `${r.deal.integrationId}:${r.deal.ownerExternalId}` : null;
      const cid = contactIdOf(r.evidence);
      const c = cid ? contactBy.get(cid) : undefined;
      return c?.ownerExternalId ? `${c.integrationId}:${c.ownerExternalId}` : null;
    };
    const inScope = (r: RecRow) => {
      if (!mine) return true;
      const key = ownerKeyOf(r);
      return key !== null && mine.has(key);
    };

    const toItem = (r: RecRow): TodayItem => {
      const { kind, ref } = subjectOf(r);
      const ownerKey = ownerKeyOf(r);
      const owner = ownerKey ? ownerBy.get(ownerKey) : undefined;
      let reasons: TodayReason[] = [];
      let limitedSignal = false;
      let timeline: TodayItem["timeline"] = [];
      let name = r.title;
      let externalId = ref.externalId ?? null;
      let integrationId: string | null = null;

      if (kind === "deal") {
        const ev = opportunityHealthEvidenceSchema.safeParse(r.evidence);
        if (ev.success) {
          reasons = ev.data.reasons;
          limitedSignal = ev.data.emailCoverage.limitedSignal;
          timeline = buildTimeline([
            { label: "They emailed", at: ev.data.lastInboundAt },
            { label: "We emailed", at: ev.data.lastOutboundAt },
            { label: "Activity logged in the CRM", at: ev.data.crmLastActivityAt },
          ]);
        }
        if (r.deal) {
          name = r.deal.name;
          externalId = r.deal.externalId;
          integrationId = r.deal.integrationId;
          const next = r.deal.nextActivityAt?.toISOString() ?? null;
          if (next) timeline = buildTimeline([...timeline, { label: "Next step scheduled", at: next }]);
        }
      } else if (kind === "lead") {
        const ev = leadHealthEvidenceSchema.safeParse(r.evidence);
        if (ev.success) {
          reasons = ev.data.reasons;
          limitedSignal = ev.data.limitedSignal;
          timeline = buildTimeline([
            { label: "They emailed", at: ev.data.lastInboundAt },
            { label: "We emailed", at: ev.data.lastOutboundAt },
            { label: "Activity logged in the CRM", at: ev.data.crmLastActivityAt },
            { label: "Became a qualified lead", at: ev.data.qualificationAt },
            { label: "Next step scheduled", at: ev.data.nextActivityAt },
          ]);
          const c = contactBy.get(ev.data.contact.id);
          if (c) {
            name = personName(c) ?? c.email ?? r.title;
            externalId = c.externalId;
            integrationId = c.integrationId;
          }
        }
      }

      const integration = integrationId ? integrationBy.get(integrationId) : undefined;
      const provider = integration?.provider ?? ref.provider ?? null;
      const crmHref =
        provider === "HUBSPOT" && externalId ? hubspotRecordUrl(integration?.externalAccountId, kind, externalId) : null;
      const amount = r.deal?.amount ? Number(r.deal.amount.toString()) : null;
      const described = reasons.map((x) => describeReason(kind, x));
      return {
        id: r.id,
        kind,
        name,
        title: r.title,
        severity: r.severity,
        tone: toneForSeverity(r.severity),
        amount: amount !== null && Number.isFinite(amount) ? amount : null,
        currency: r.deal?.currency ?? null,
        ownerName: owner ? (personName(owner) ?? owner.email) : null,
        reason: described[0] ?? r.summary,
        reasons: described,
        timeline,
        limitedSignal,
        appHref: r.dealId ? `/opportunities/${r.dealId}` : null,
        crmHref,
        crmName: provider ? (CRM_LABEL[provider] ?? null) : null,
        lastDetectedAt: r.lastDetectedAt?.toISOString() ?? null,
        draftSavedAt: null,
      };
    };

    const scoped = open.filter(inScope).map(toItem).sort(compareTodayItems);
    // Drafts this rep saved to Gmail (their own only; the draft text is never stored).
    if (scoped.length) {
      const saved = await tx.proposedAction.findMany({
        where: {
          organizationId: auth.organizationId,
          createdByUserId: auth.userId,
          actionType: "gmail.create_draft",
          status: "EXECUTED",
          recommendationId: { in: scoped.map((i) => i.id) },
        },
        select: { recommendationId: true, executedAt: true },
      });
      const latest = new Map<string, string>();
      for (const a of saved) {
        const at = a.executedAt?.toISOString();
        if (a.recommendationId && at && at > (latest.get(a.recommendationId) ?? "")) latest.set(a.recommendationId, at);
      }
      for (const item of scoped) item.draftSavedAt = latest.get(item.id) ?? null;
    }
    const filtered = filterTodayItems(scoped, opts.filter ?? "all");
    return {
      items: filtered,
      counts: {
        all: scoped.length,
        leads: scoped.filter((i) => i.kind === "lead").length,
        deals: scoped.filter((i) => i.kind === "deal").length,
        atRisk: scoped.filter((i) => i.tone === "risk").length,
        needsAttention: scoped.filter((i) => i.tone === "attention").length,
        doneToday: done.filter(inScope).length,
      },
    };
  });
}
