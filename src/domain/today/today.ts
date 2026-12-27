/**
 * Today queue — pure helpers (no I/O). The queue is built from OPEN
 * recommendations; these functions decide wording, order and grouping.
 * Everything here works from metadata only (reason codes, dates, counts).
 */

/** deal = Opportunity Health, lead = Lead Health, other = any other responsibility. */
export type TodayKind = "deal" | "lead" | "other";
export type TodayFilter = "all" | "leads" | "deals";
export type TodayTone = "risk" | "attention";

export interface TodayReason {
  code: string;
  state: "NEEDS_ATTENTION" | "AT_RISK";
  days?: number;
  at?: string;
}

export interface TodayTimelineEntry {
  label: string;
  at: string;
}

export interface TodayItem {
  id: string;
  kind: TodayKind;
  name: string;
  title: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  tone: TodayTone;
  /** Deal amount as a number (null for leads or deals without an amount). */
  amount: number | null;
  currency: string | null;
  ownerName: string | null;
  reason: string;
  reasons: string[];
  timeline: TodayTimelineEntry[];
  limitedSignal: boolean;
  /** In-app page for the subject, when there is one. */
  appHref: string | null;
  /** The record in the CRM, when we can build a link. */
  crmHref: string | null;
  crmName: string | null;
  lastDetectedAt: string | null;
  /** When the signed-in rep last saved a follow-up draft for this item to Gmail. */
  draftSavedAt: string | null;
}

const SEVERITY_RANK: Record<TodayItem["severity"], number> = { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 };

export function toneForSeverity(severity: TodayItem["severity"]): TodayTone {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK.HIGH ? "risk" : "attention";
}

/** Highest risk first, then the biggest deal, then the most recently detected. */
export function compareTodayItems(a: TodayItem, b: TodayItem): number {
  const bySeverity = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
  if (bySeverity !== 0) return bySeverity;
  const byAmount = (b.amount ?? -1) - (a.amount ?? -1);
  if (byAmount !== 0) return byAmount;
  return (b.lastDetectedAt ?? "").localeCompare(a.lastDetectedAt ?? "");
}

export function filterTodayItems(items: TodayItem[], filter: TodayFilter): TodayItem[] {
  if (filter === "leads") return items.filter((i) => i.kind === "lead");
  if (filter === "deals") return items.filter((i) => i.kind === "deal");
  return items;
}

export function parseTodayFilter(value: string | undefined): TodayFilter {
  return value === "leads" || value === "deals" ? value : "all";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One plain sentence per reason code. `days` meaning follows each detector. */
export function describeReason(kind: TodayKind, reason: TodayReason): string {
  const d = reason.days;
  const subject = kind === "deal" ? "deal" : kind === "lead" ? "lead" : "record";
  switch (reason.code) {
    case "AWAITING_OUR_REPLY":
      return d !== undefined
        ? `They wrote last and have waited ${plural(d, kind === "lead" ? "working day" : "day")} for a reply.`
        : "They wrote last and are waiting for a reply.";
    case "AWAITING_BUYER_REPLY":
      return d !== undefined
        ? `We wrote last, ${plural(d, kind === "lead" ? "working day" : "day")} ago, and they haven't replied.`
        : "We wrote last and they haven't replied.";
    case "INACTIVE":
      return d !== undefined ? `No activity on this ${subject} for ${plural(d, "day")}.` : `No recent activity on this ${subject}.`;
    case "NO_NEXT_ACTIVITY":
      return "No next step is scheduled in the CRM.";
    case "PAST_CLOSE_DATE":
      return d !== undefined ? `The close date passed ${plural(d, "day")} ago.` : "The close date has passed.";
    case "UNTRACKABLE":
      return "No contacts on this deal, so emails can't be matched.";
    case "NO_FIRST_TOUCH":
      return d !== undefined ? `Qualified ${plural(d, "working day")} ago and nobody has reached out yet.` : "Qualified, and nobody has reached out yet.";
    default:
      return "Needs a look.";
  }
}

/** Newest first; entries without a date are dropped. */
export function buildTimeline(entries: Array<{ label: string; at: string | null | undefined }>): TodayTimelineEntry[] {
  return entries
    .filter((e): e is { label: string; at: string } => typeof e.at === "string" && e.at.length > 0)
    .sort((a, b) => b.at.localeCompare(a.at));
}

/** HubSpot record link. objectType 0-3 = deal, 0-1 = contact. */
export function hubspotRecordUrl(portalId: string | null | undefined, kind: TodayKind, externalId: string): string | null {
  if (kind === "other") return null;
  if (!portalId || !/^\d{1,20}$/.test(portalId) || !/^\d{1,30}$/.test(externalId)) return null;
  return `https://app.hubspot.com/contacts/${portalId}/record/${kind === "deal" ? "0-3" : "0-1"}/${externalId}`;
}

/** Midnight (as a UTC instant) of the calendar day `now` falls on in `timeZone`. */
export function startOfDayInZone(now: Date, timeZone: string): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  const offsetMs = asUtc - Math.floor(now.getTime() / 1000) * 1000;
  const localMidnightAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"));
  return new Date(localMidnightAsUtc - offsetMs);
}

export function isValidTimeZone(tz: string | undefined): tz is string {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function greetingFor(now: Date, timeZone: string): string {
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(now));
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

export const KIND_LABEL: Record<TodayKind, string> = { deal: "Deal", lead: "New lead", other: "Follow-up" };

export function formatMoney(amount: number | null, currency: string | null): string | null {
  if (amount === null) return null;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: currency || "USD", maximumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount).toLocaleString("en-US")}${currency ? ` ${currency}` : ""}`;
  }
}
