import "server-only";

import {
  type CrmCompanyRecord,
  type CrmContactRecord,
  type CrmDealRecord,
  type CrmOwnerRecord,
  type CrmStageRecord,
  NO_CONTACT_LEAD_FIELDS,
} from "@/domain/crm/types";
import { normalizeDomain } from "@/domain/email/activity";
import { normalizeEmailAddress } from "@/domain/email/participants";
import { crmAmount, crmDate, crmEndOfDay, crmId, crmText, latest } from "@/server/crm/crm-http";

import type { PipedriveActivity, PipedriveDeal, PipedriveOrganization, PipedrivePerson } from "./pipedrive.types";
import type { pipedrivePipelinesSchema, pipedriveStagesSchema, pipedriveUsersSchema } from "./pipedrive.types";
import type { z } from "zod";

/**
 * Pipedrive → provider-neutral CRM records.
 *
 * Pipedrive stages are never "closed": a deal in any stage can be won or
 * lost. So stage records leave isClosed/isWon unknown (null) and the sync
 * takes open/closed from the deal's own status (open | won | lost).
 */
export const DEAL_INCLUDE_FIELDS = [
  "next_activity_date",
  "last_activity_id",
  "last_incoming_mail_time",
  "last_outgoing_mail_time",
] as const;

/** Pipedrive timestamps are UTC ("2026-12-13 10:00:00" in v1, RFC 3339 in v2). */
export function pipedriveTime(v: string | null | undefined): Date | null {
  if (!v) return null;
  const s = v.trim();
  return crmDate(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(" ", "T")}Z` : s);
}

/** When an activity happened: when it was marked done, else its due date/time (UTC). */
export function activityTime(a: PipedriveActivity): Date | null {
  const done = pipedriveTime(a.marked_as_done_time);
  if (done) return done;
  if (!a.due_date) return null;
  if (a.due_time && /^\d{2}:\d{2}(:\d{2})?$/.test(a.due_time.trim())) {
    const t = a.due_time.trim();
    return crmDate(`${a.due_date.trim()}T${t.length === 5 ? `${t}:00` : t}Z`);
  }
  return crmEndOfDay(a.due_date);
}

export function mapPipedriveDeal(d: PipedriveDeal, lastActivity: Map<string, Date>): CrmDealRecord {
  const status = d.status ?? null;
  const isClosed = status === "won" || status === "lost" ? true : status === "open" ? false : null;
  const isWon = status === "won" ? true : status === "lost" || status === "open" ? false : null;
  const closeDate = isClosed
    ? (pipedriveTime(d.won_time) ?? pipedriveTime(d.lost_time) ?? pipedriveTime(d.close_time))
    : crmEndOfDay(d.expected_close_date);
  const lastIn = pipedriveTime(d.last_incoming_mail_time);
  const lastOut = pipedriveTime(d.last_outgoing_mail_time);
  const lastAct = d.last_activity_id ? (lastActivity.get(d.last_activity_id) ?? null) : null;
  const personId = crmId(d.person_id);
  const orgId = crmId(d.org_id);
  return {
    externalId: d.id,
    name: crmText(d.title) ?? "Untitled deal",
    amount: crmAmount(d.value),
    currency: crmText(d.currency, 8),
    pipelineExternalId: crmId(d.pipeline_id),
    stageExternalId: crmId(d.stage_id),
    ownerExternalId: crmId(d.owner_id),
    isClosed,
    isWon,
    closeDate,
    externalCreatedAt: pipedriveTime(d.add_time),
    externalUpdatedAt: pipedriveTime(d.update_time),
    crmLastActivityAt: latest(lastAct, lastIn, lastOut),
    crmLastContactedAt: latest(lastIn, lastOut),
    nextActivityAt: crmEndOfDay(d.next_activity_date),
    contactIds: personId ? [personId] : [],
    companyIds: orgId ? [orgId] : [],
  };
}

export function mapPipedrivePerson(p: PipedrivePerson): CrmContactRecord {
  const emails = (p.emails ?? []).filter((e) => typeof e.value === "string" && e.value.includes("@"));
  const email = (emails.find((e) => e.primary) ?? emails[0])?.value ?? null;
  const [first, ...rest] = (crmText(p.name) ?? "").split(" ");
  return {
    externalId: p.id,
    email: email ? normalizeEmailAddress(email) : null,
    firstName: crmText(p.first_name, 100) ?? (crmText(first, 100) || null),
    lastName: crmText(p.last_name, 100) ?? (p.first_name ? null : crmText(rest.join(" "), 100)),
    externalUpdatedAt: pipedriveTime(p.update_time),
    ...NO_CONTACT_LEAD_FIELDS,
  };
}

export function mapPipedriveOrganization(o: PipedriveOrganization): CrmCompanyRecord {
  return {
    externalId: o.id,
    name: crmText(o.name),
    domain: normalizeDomain(o.website ?? undefined),
    externalUpdatedAt: pipedriveTime(o.update_time),
  };
}

export function mapPipedriveUser(u: z.infer<typeof pipedriveUsersSchema>["data"][number]): CrmOwnerRecord {
  const name = crmText(u.name, 200) ?? "";
  const space = name.indexOf(" ");
  return {
    externalId: u.id,
    email: u.email ? normalizeEmailAddress(u.email) : null,
    firstName: (space > 0 ? name.slice(0, space) : name).slice(0, 100) || null,
    lastName: space > 0 ? name.slice(space + 1).slice(0, 100) || null : null,
    archived: u.active_flag === false,
  };
}

export function mapPipedriveStages(
  pipelines: z.infer<typeof pipedrivePipelinesSchema>["data"],
  stages: z.infer<typeof pipedriveStagesSchema>["data"],
): CrmStageRecord[] {
  const pipelineName = new Map(pipelines.filter((p) => !p.is_deleted).map((p) => [p.id, crmText(p.name) ?? p.id]));
  return stages
    .filter((s) => !s.is_deleted && pipelineName.has(s.pipeline_id))
    .map((s) => {
      const prob = typeof s.deal_probability === "number" && Number.isFinite(s.deal_probability) ? s.deal_probability : null;
      return {
        pipelineExternalId: s.pipeline_id,
        pipelineLabel: pipelineName.get(s.pipeline_id)!,
        externalId: s.id,
        label: crmText(s.name) ?? s.id,
        displayOrder: s.order_nr ?? 0,
        isClosed: null,
        isWon: null,
        probability: prob === null ? null : Math.min(1, Math.max(0, prob / 100)),
      };
    });
}
