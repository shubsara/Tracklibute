import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { AuthContext } from "@/domain/auth/auth-context";
import { disconnectAppDb } from "@/server/db/client";
import { syncHubSpot } from "@/server/integrations/hubspot/hubspot-sync.service";
import { runLeadHealth } from "@/server/lead-health/lead-health.service";
import { runOpportunityHealth } from "@/server/opportunity-health/opportunity-health.service";
import { actOnRecommendation } from "@/server/recommendations/recommendations.service";
import { installSystemResponsibilities } from "@/server/responsibilities/responsibilities.service";
import { getToday } from "@/server/today/today.service";

import type { FakeHubSpot } from "./support/fake-hubspot";
import { closeOwnerDb, createOrgFixture, type OrgFixture, ownerDb } from "./support/fixtures";
import { connectHubSpotFixture, isoDaysAgo } from "./support/hubspot-fixtures";
import { startFakeHubSpotEnv } from "./support/hubspot-env";

let hubspot: FakeHubSpot;
let org: OrgFixture;
let admin: AuthContext;
let rep: AuthContext & { email: string };
let bigDealId: string;
let smallDealId: string;
let staleDealId: string;
let leadContactId: string;

beforeAll(async () => {
  hubspot = await startFakeHubSpotEnv();
  org = await createOrgFixture("todayq");
  admin = org.members.ADMIN;
  rep = org.members.MEMBER;
  await installSystemResponsibilities(admin);
  await connectHubSpotFixture(hubspot, admin, "778899");
  const repOwner = hubspot.addOwner({ email: rep.email, firstName: "Riya", lastName: "Rep" });
  const otherOwner = hubspot.addOwner({ email: "someone-else@seller.test", firstName: "Sam", lastName: "Other" });

  const buyer = hubspot.addContact("buyer@today-buyer.io", { lifecyclestage: "opportunity" });
  // Two "no next step" deals (needs attention): the bigger one should sort first.
  const big = hubspot.addDeal(
    { dealname: "Big Deal", amount: "48000", hubspot_owner_id: repOwner.id, createdate: isoDaysAgo(2), notes_last_updated: isoDaysAgo(1), notes_next_activity_date: null },
    { contacts: [buyer.id] },
  );
  const small = hubspot.addDeal(
    { dealname: "Small Deal", amount: "1200", hubspot_owner_id: otherOwner.id, createdate: isoDaysAgo(2), notes_last_updated: isoDaysAgo(1), notes_next_activity_date: null },
    { contacts: [buyer.id] },
  );
  // A long-silent deal (at risk): riskiest, so first despite a smaller amount.
  const stale = hubspot.addDeal(
    { dealname: "Stale Deal", amount: "900", hubspot_owner_id: otherOwner.id, createdate: isoDaysAgo(120), notes_last_updated: null, notes_next_activity_date: null },
    { contacts: [buyer.id] },
  );
  // A qualified lead with no deal and no first touch, owned by the rep.
  const lead = hubspot.addContact("lead@today-buyer.io", {
    firstname: "Lena",
    lastname: "Lead",
    lifecyclestage: "salesqualifiedlead",
    hubspot_owner_id: repOwner.id,
    hs_lead_status: "IN_PROGRESS",
    hs_v2_date_entered_salesqualifiedlead: isoDaysAgo(8),
    createdate: isoDaysAgo(8),
  });

  await syncHubSpot(admin, { trigger: "manual" });
  await runOpportunityHealth(admin, { trigger: "cron" });
  await runLeadHealth(admin, { trigger: "manual" });

  const deal = (externalId: string) => ownerDb().crmDeal.findFirstOrThrow({ where: { organizationId: org.organizationId, externalId } });
  bigDealId = (await deal(big.id)).id;
  smallDealId = (await deal(small.id)).id;
  staleDealId = (await deal(stale.id)).id;
  leadContactId = (await ownerDb().crmContact.findFirstOrThrow({ where: { organizationId: org.organizationId, externalId: lead.id } })).externalId;
});

afterAll(async () => {
  await hubspot.stop();
  await disconnectAppDb();
  await closeOwnerDb();
});

describe("Today queue", () => {
  it("lists open deals and leads, riskiest first, then by deal value", async () => {
    const today = await getToday(admin, { timeZone: "Asia/Kolkata" });
    const names = today.items.map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(["Big Deal", "Small Deal", "Stale Deal", "Lena Lead"]));

    const stale = today.items.find((i) => i.name === "Stale Deal")!;
    const big = today.items.find((i) => i.name === "Big Deal")!;
    const small = today.items.find((i) => i.name === "Small Deal")!;
    expect(stale.tone).toBe("risk");
    expect(big.tone).toBe("attention");
    expect(names.indexOf("Stale Deal")).toBeLessThan(names.indexOf("Big Deal"));
    expect(names.indexOf("Big Deal")).toBeLessThan(names.indexOf("Small Deal"));

    expect(big).toMatchObject({ kind: "deal", amount: 48000, ownerName: "Riya Rep", appHref: `/opportunities/${bigDealId}`, crmName: "HubSpot" });
    expect(big.crmHref).toMatch(/^https:\/\/app\.hubspot\.com\/contacts\/778899\/record\/0-3\/\d+$/);
    expect(big.reasons).toContain("No next step is scheduled in the CRM.");
    expect(small.appHref).toBe(`/opportunities/${smallDealId}`);

    const lead = today.items.find((i) => i.name === "Lena Lead")!;
    expect(lead).toMatchObject({ kind: "lead", amount: null, appHref: null, ownerName: "Riya Rep" });
    expect(lead.crmHref).toBe(`https://app.hubspot.com/contacts/778899/record/0-1/${leadContactId}`);

    expect(today.counts).toMatchObject({ all: today.items.length, deals: 3, leads: 1, doneToday: 0 });
    expect(today.counts.atRisk + today.counts.needsAttention).toBe(today.counts.all);
    // Never writes to the CRM.
    expect(hubspot.writeRequests()).toEqual([]);
  });

  it("filters by kind and by owner", async () => {
    const leads = await getToday(admin, { filter: "leads" });
    expect(leads.items.map((i) => i.kind)).toEqual(["lead"]);
    expect(leads.counts.all).toBeGreaterThan(leads.items.length); // counts stay whole-list

    const deals = await getToday(admin, { filter: "deals" });
    expect(deals.items.every((i) => i.kind === "deal")).toBe(true);

    const mine = await getToday(rep, { mine: true });
    expect(mine.items.map((i) => i.name).sort()).toEqual(["Big Deal", "Lena Lead"]);
  });

  it("'I handled it' takes an item off the queue and counts it as done today", async () => {
    const before = await getToday(rep, {});
    const rec = before.items.find((i) => i.name === "Big Deal")!;
    await actOnRecommendation(rep, rec.id, "accept");
    const after = await getToday(rep, { timeZone: "UTC" });
    expect(after.items.find((i) => i.id === rec.id)).toBeUndefined();
    expect(after.counts.doneToday).toBe(1);
    expect((await getToday(rep, { mine: true })).counts.doneToday).toBe(1);

    const staleRec = after.items.find((i) => i.name === "Stale Deal")!;
    await actOnRecommendation(rep, staleRec.id, "snooze", { days: 2 });
    const snoozed = await getToday(rep, {});
    expect(snoozed.items.find((i) => i.id === staleRec.id)).toBeUndefined();
    expect(snoozed.counts.doneToday).toBe(1); // a snooze is not "done"
    expect(staleDealId).toBeTruthy();
  });

  it("is scoped to the caller's organization", async () => {
    const other = await createOrgFixture("todayq-other");
    const theirs = await getToday(other.members.ADMIN, {});
    // Only the other org's own fixture recommendation; none of ours.
    expect(theirs.items.map((i) => i.name)).toEqual(["rec todayq-other"]);
    expect(theirs.items[0]).toMatchObject({ kind: "other", crmHref: null });
    expect(theirs.counts).toMatchObject({ deals: 0, leads: 0, doneToday: 0 });
  });
});
