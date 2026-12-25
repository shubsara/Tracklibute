import { describe, expect, it } from "vitest";

import {
  buildTimeline,
  compareTodayItems,
  describeReason,
  filterTodayItems,
  formatMoney,
  greetingFor,
  hubspotRecordUrl,
  isValidTimeZone,
  parseTodayFilter,
  startOfDayInZone,
  type TodayItem,
  toneForSeverity,
} from "@/domain/today/today";
import { safeReturnTo } from "@/lib/safe-return-to";

const item = (o: Partial<TodayItem>): TodayItem => ({
  id: "x",
  kind: "deal",
  name: "n",
  title: "t",
  severity: "MEDIUM",
  tone: "attention",
  amount: null,
  currency: null,
  ownerName: null,
  reason: "",
  reasons: [],
  timeline: [],
  limitedSignal: false,
  appHref: null,
  crmHref: null,
  crmName: null,
  lastDetectedAt: null,
  draftSavedAt: null,
  ...o,
});

describe("today helpers", () => {
  it("sorts by severity, then amount (no amount last), then newest detection", () => {
    const rows = [
      item({ id: "small", severity: "MEDIUM", amount: 100 }),
      item({ id: "lead", severity: "MEDIUM", amount: null, kind: "lead" }),
      item({ id: "risk", severity: "HIGH", amount: 5 }),
      item({ id: "big", severity: "MEDIUM", amount: 9000 }),
      item({ id: "older", severity: "LOW", lastDetectedAt: "2026-12-01T00:00:00.000Z" }),
      item({ id: "newer", severity: "LOW", lastDetectedAt: "2026-12-10T00:00:00.000Z" }),
    ];
    expect(rows.sort(compareTodayItems).map((r) => r.id)).toEqual(["risk", "big", "small", "lead", "newer", "older"]);
  });

  it("maps severity to a tone", () => {
    expect(toneForSeverity("CRITICAL")).toBe("risk");
    expect(toneForSeverity("HIGH")).toBe("risk");
    expect(toneForSeverity("MEDIUM")).toBe("attention");
    expect(toneForSeverity("LOW")).toBe("attention");
  });

  it("filters and parses filters", () => {
    const rows = [item({ id: "d" }), item({ id: "l", kind: "lead" })];
    expect(filterTodayItems(rows, "leads").map((r) => r.id)).toEqual(["l"]);
    expect(filterTodayItems(rows, "deals").map((r) => r.id)).toEqual(["d"]);
    expect(filterTodayItems(rows, "all")).toHaveLength(2);
    expect(parseTodayFilter("leads")).toBe("leads");
    expect(parseTodayFilter("nope")).toBe("all");
    expect(parseTodayFilter(undefined)).toBe("all");
  });

  it("describes every reason code in plain words", () => {
    expect(describeReason("deal", { code: "AWAITING_OUR_REPLY", state: "AT_RISK", days: 3 })).toBe("They wrote last and have waited 3 days for a reply.");
    expect(describeReason("lead", { code: "AWAITING_OUR_REPLY", state: "AT_RISK", days: 1 })).toBe("They wrote last and have waited 1 working day for a reply.");
    expect(describeReason("deal", { code: "INACTIVE", state: "AT_RISK", days: 21 })).toBe("No activity on this deal for 21 days.");
    expect(describeReason("deal", { code: "NO_NEXT_ACTIVITY", state: "NEEDS_ATTENTION" })).toBe("No next step is scheduled in the CRM.");
    expect(describeReason("deal", { code: "PAST_CLOSE_DATE", state: "AT_RISK", days: 4 })).toBe("The close date passed 4 days ago.");
    expect(describeReason("lead", { code: "NO_FIRST_TOUCH", state: "AT_RISK", days: 6 })).toBe("Qualified 6 working days ago and nobody has reached out yet.");
    expect(describeReason("deal", { code: "UNTRACKABLE", state: "NEEDS_ATTENTION" })).toContain("No contacts");
    expect(describeReason("deal", { code: "AWAITING_BUYER_REPLY", state: "NEEDS_ATTENTION", days: 5 })).toBe("We wrote last, 5 days ago, and they haven't replied.");
    expect(describeReason("deal", { code: "SOMETHING_NEW", state: "NEEDS_ATTENTION" })).toBe("Needs a look.");
  });

  it("builds a newest-first timeline without empty dates", () => {
    expect(
      buildTimeline([
        { label: "a", at: "2026-12-01T00:00:00.000Z" },
        { label: "b", at: null },
        { label: "c", at: "2026-12-05T00:00:00.000Z" },
        { label: "d", at: undefined },
      ]),
    ).toEqual([
      { label: "c", at: "2026-12-05T00:00:00.000Z" },
      { label: "a", at: "2026-12-01T00:00:00.000Z" },
    ]);
  });

  it("builds HubSpot links only from numeric ids", () => {
    expect(hubspotRecordUrl("123", "deal", "456")).toBe("https://app.hubspot.com/contacts/123/record/0-3/456");
    expect(hubspotRecordUrl("123", "lead", "456")).toBe("https://app.hubspot.com/contacts/123/record/0-1/456");
    expect(hubspotRecordUrl(null, "deal", "456")).toBeNull();
    expect(hubspotRecordUrl("123", "deal", "../x")).toBeNull();
    expect(hubspotRecordUrl("evil.com/", "deal", "1")).toBeNull();
  });

  it("finds local midnight in a time zone", () => {
    // 2026-12-17 02:00 IST is 2026-12-16 20:30 UTC; IST midnight is 2026-12-16 18:30 UTC.
    expect(startOfDayInZone(new Date("2026-12-16T20:30:00.000Z"), "Asia/Kolkata").toISOString()).toBe("2026-12-16T18:30:00.000Z");
    expect(startOfDayInZone(new Date("2026-12-17T10:15:00.000Z"), "UTC").toISOString()).toBe("2026-12-17T00:00:00.000Z");
    expect(startOfDayInZone(new Date("2026-12-17T03:00:00.000Z"), "America/New_York").toISOString()).toBe("2026-12-16T05:00:00.000Z");
  });

  it("validates time zones and greets by local hour", () => {
    expect(isValidTimeZone("Asia/Kolkata")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone(undefined)).toBe(false);
    expect(greetingFor(new Date("2026-12-17T03:00:00.000Z"), "Asia/Kolkata")).toBe("Good morning");
    expect(greetingFor(new Date("2026-12-17T09:00:00.000Z"), "Asia/Kolkata")).toBe("Good afternoon");
    expect(greetingFor(new Date("2026-12-17T14:00:00.000Z"), "Asia/Kolkata")).toBe("Good evening");
  });

  it("formats money", () => {
    expect(formatMoney(48000, "USD")).toBe("$48,000");
    expect(formatMoney(null, "USD")).toBeNull();
    expect(formatMoney(1200, null)).toBe("$1,200");
  });
});

describe("safeReturnTo", () => {
  it("keeps same-site paths and rejects anything a browser could read as another site", () => {
    expect(safeReturnTo("/?filter=leads&mine=true", "/x")).toBe("/?filter=leads&mine=true");
    expect(safeReturnTo("/recommendations", "/x")).toBe("/recommendations");
    expect(safeReturnTo("//evil.com", "/x")).toBe("/x");
    expect(safeReturnTo("/\\evil.com", "/x")).toBe("/x");
    expect(safeReturnTo("https://evil.com", "/x")).toBe("/x");
    expect(safeReturnTo("/a\nb", "/x")).toBe("/x");
    expect(safeReturnTo(42, "/x")).toBe("/x");
    expect(safeReturnTo("", "/x")).toBe("/x");
  });
});
