import "server-only";

import { createHash } from "node:crypto";

import { type CrmCompanyRecord, type CrmContactRecord, type CrmDealRecord, type CrmOwnerRecord, type CrmStageRecord, NO_CONTACT_LEAD_FIELDS } from "@/domain/crm/types";
import { normalizeDomain } from "@/domain/email/activity";
import { normalizeEmailAddress } from "@/domain/email/participants";
import { crmAmount, crmDate, crmEndOfDay, crmId, crmText } from "@/server/crm/crm-http";

import type { ZohoAccount, ZohoContact, ZohoDeal, ZohoPipeline, ZohoStageMap, ZohoUser } from "./zoho.types";

/**
 * Zoho CRM → provider-neutral CRM records.
 *
 * A Zoho deal carries its stage as a picklist VALUE ("Closed Won"), not an
 * id. Stage metadata (pipelines, or the Stage field's picklist when the
 * edition has no pipelines) gives each value an id and a forecast type
 * (Open / Closed Won / Closed Lost). The source keeps a {@link ZohoStageIndex}
 * so every deal maps to the same pipeline/stage ids as the stage records and
 * gets its open/won status from the forecast type.
 */
export const ZOHO_DEFAULT_PIPELINE_ID = "zoho_default";
/** Deal fields Tracklibute reads; only those that exist in the org are requested. */
export const DEAL_FIELDS = [
  "Deal_Name",
  "Amount",
  "Currency",
  "Stage",
  "Pipeline",
  "Owner",
  "Closing_Date",
  "Created_Time",
  "Modified_Time",
  "Last_Activity_Time",
  "Contact_Name",
  "Account_Name",
] as const;
/** Present in every Zoho CRM edition; used when field metadata cannot be read. */
export const CORE_DEAL_FIELDS = ["Deal_Name", "Amount", "Stage", "Owner", "Closing_Date", "Created_Time", "Modified_Time"] as const;
export const CONTACT_FIELDS = ["Email", "First_Name", "Last_Name", "Modified_Time"] as const;
export const ACCOUNT_FIELDS = ["Account_Name", "Website", "Modified_Time"] as const;

export interface ZohoStageRef {
  pipelineExternalId: string;
  stageExternalId: string;
  isClosed: boolean | null;
  isWon: boolean | null;
}

export interface ZohoStageIndex {
  stages: CrmStageRecord[];
  byPipeline: Map<string, ZohoStageRef>;
  byValue: Map<string, ZohoStageRef>;
}

export function forecastStatus(forecastType: string | null | undefined): { isClosed: boolean | null; isWon: boolean | null } {
  switch ((forecastType ?? "").trim().toLowerCase()) {
    case "closed won":
      return { isClosed: true, isWon: true };
    case "closed lost":
      return { isClosed: true, isWon: false };
    case "open":
      return { isClosed: false, isWon: false };
    default:
      return { isClosed: null, isWon: null };
  }
}

/** A stable id for a stage value with no usable id of its own. */
export function stageKey(value: string): string {
  return `s_${createHash("sha256").update(value.trim().toLowerCase()).digest("hex").slice(0, 20)}`;
}

const norm = (v: string | null | undefined) => (v ?? "").trim().toLowerCase();

export function emptyStageIndex(): ZohoStageIndex {
  return { stages: [], byPipeline: new Map(), byValue: new Map() };
}

/**
 * Build the index from pipelines (preferred) or, when the edition has none,
 * from the Stage field's picklist under one default pipeline.
 */
export function buildZohoStageIndex(pipelines: readonly ZohoPipeline[], stagePicklist: readonly ZohoStageMap[] | null): ZohoStageIndex {
  const index = emptyStageIndex();
  const add = (pipelineId: string, pipelineLabel: string, maps: readonly ZohoStageMap[]) => {
    maps.forEach((m, i) => {
      const value = crmText(m.actual_value) ?? crmText(m.display_value);
      if (!value) return;
      const stageId = crmId(m.id) ?? stageKey(value);
      const { isClosed, isWon } = forecastStatus(m.forecast_type);
      if (index.stages.some((s) => s.pipelineExternalId === pipelineId && s.externalId === stageId)) return;
      index.stages.push({
        pipelineExternalId: pipelineId,
        pipelineLabel,
        externalId: stageId,
        label: crmText(m.display_value) ?? value,
        displayOrder: typeof m.sequence_number === "number" ? m.sequence_number : i,
        isClosed,
        isWon,
        probability: typeof m.probability === "number" ? Math.max(0, Math.min(1, m.probability / 100)) : null,
      });
      const ref: ZohoStageRef = { pipelineExternalId: pipelineId, stageExternalId: stageId, isClosed, isWon };
      for (const v of new Set([norm(m.actual_value), norm(m.display_value)])) {
        if (!v) continue;
        index.byPipeline.set(`${pipelineId}\u0000${v}`, ref);
        if (!index.byValue.has(v)) index.byValue.set(v, ref);
      }
    });
  };
  const seen = new Set<string>();
  for (const p of pipelines) {
    const pid = crmId(p.id);
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    add(pid, crmText(p.display_value) ?? crmText(p.actual_value) ?? pid, p.maps);
  }
  if (!seen.size && stagePicklist?.length) add(ZOHO_DEFAULT_PIPELINE_ID, "Deals", stagePicklist);
  return index;
}

/** Zoho date-times carry an offset; dates (YYYY-MM-DD) mean the end of that day (UTC). */
const zohoTime = (v: string | null | undefined) => crmDate(v ?? null);

export function mapZohoDeal(
  d: ZohoDeal,
  index: ZohoStageIndex,
  orgCurrency: string | null,
  nextActivity: ReadonlyMap<string, Date>,
): CrmDealRecord {
  const stageValue = norm(d.Stage);
  const pipelineId = crmId(d.Pipeline?.id ?? null);
  const ref =
    (stageValue && pipelineId ? index.byPipeline.get(`${pipelineId}\u0000${stageValue}`) : undefined) ??
    (stageValue ? index.byValue.get(stageValue) : undefined);
  const contactId = crmId(d.Contact_Name?.id ?? null);
  const accountId = crmId(d.Account_Name?.id ?? null);
  const closeDate = crmEndOfDay(d.Closing_Date ?? null);
  return {
    externalId: d.id,
    name: crmText(d.Deal_Name) ?? "Untitled deal",
    amount: crmAmount(d.Amount ?? null),
    currency: crmText(d.Currency, 8) ?? orgCurrency,
    pipelineExternalId: ref?.pipelineExternalId ?? pipelineId,
    stageExternalId: ref?.stageExternalId ?? (d.Stage ? stageKey(d.Stage) : null),
    ownerExternalId: crmId(d.Owner?.id ?? null),
    isClosed: ref?.isClosed ?? null,
    isWon: ref?.isWon ?? null,
    closeDate,
    externalCreatedAt: zohoTime(d.Created_Time),
    externalUpdatedAt: zohoTime(d.Modified_Time),
    crmLastActivityAt: zohoTime(d.Last_Activity_Time),
    // Zoho has no deal-level "last contacted" field; email activity comes from Gmail.
    crmLastContactedAt: null,
    nextActivityAt: nextActivity.get(d.id) ?? null,
    contactIds: contactId ? [contactId] : [],
    companyIds: accountId ? [accountId] : [],
  };
}

export function mapZohoUser(u: ZohoUser): CrmOwnerRecord {
  const parts = (u.full_name ?? "").trim().split(/\s+/).filter(Boolean);
  return {
    externalId: u.id,
    email: u.email ? normalizeEmailAddress(u.email) : null,
    firstName: crmText(u.first_name) ?? crmText(parts[0] ?? null),
    lastName: crmText(u.last_name) ?? crmText(parts.slice(1).join(" ") || null),
    archived: !!u.status && norm(u.status) !== "active",
  };
}

export function mapZohoContact(c: ZohoContact): CrmContactRecord {
  return {
    externalId: c.id,
    email: c.Email ? normalizeEmailAddress(c.Email) : null,
    firstName: crmText(c.First_Name),
    lastName: crmText(c.Last_Name),
    externalUpdatedAt: zohoTime(c.Modified_Time),
    ...NO_CONTACT_LEAD_FIELDS,
  };
}

export function mapZohoAccount(a: ZohoAccount): CrmCompanyRecord {
  return {
    externalId: a.id,
    name: crmText(a.Account_Name),
    domain: normalizeDomain(a.Website ?? undefined),
    externalUpdatedAt: zohoTime(a.Modified_Time),
  };
}

/** The If-Modified-Since form Zoho expects (ISO 8601 with an explicit offset). */
export function zohoIfModifiedSince(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");
}
