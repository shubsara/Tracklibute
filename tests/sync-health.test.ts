import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { disconnectAppDb } from "@/server/db/client";
import { getSyncHealth } from "@/server/integrations/sync-health.service";

import { closeOwnerDb, createOrgFixture, type OrgFixture, ownerDb } from "./support/fixtures";

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

let A: OrgFixture;
let B: OrgFixture;

beforeAll(async () => {
  A = await createOrgFixture("synchealth");
  B = await createOrgFixture("synchealthb");
  const db = ownerDb();
  // Org A: a stale CRM, the MEMBER's own mailbox needs a reconnect, the ADMIN's mailbox is failing.
  await db.integration.create({ data: { organizationId: A.organizationId, provider: "HUBSPOT", status: "CONNECTED", externalAccountId: `hs-${randomUUID()}`, lastSyncedAt: hoursAgo(5) } });
  await db.integration.create({ data: { organizationId: A.organizationId, provider: "GMAIL", status: "REAUTH_REQUIRED", ownerUserId: A.members.MEMBER.userId, externalAccountId: `gm-${randomUUID()}` } });
  await db.integration.create({ data: { organizationId: A.organizationId, provider: "GMAIL", status: "ERROR", ownerUserId: A.members.ADMIN.userId, externalAccountId: `gm-${randomUUID()}` } });
  // Org B: a failing CRM that org A must never see.
  await db.integration.create({ data: { organizationId: B.organizationId, provider: "PIPEDRIVE", status: "ERROR", externalAccountId: `pd-${randomUUID()}` } });
});

afterAll(async () => {
  await disconnectAppDb();
  await closeOwnerDb();
});

describe("sync health", () => {
  it("shows a member the org's CRM and only their own mailbox", async () => {
    const issues = await getSyncHealth(A.members.MEMBER);
    expect(issues.map((i) => [i.provider, i.kind, i.canFix])).toEqual([
      ["GMAIL", "reconnect", true],
      ["HUBSPOT", "stale", false],
    ]);
  });

  it("lets an admin fix the CRM but never surfaces another member's mailbox", async () => {
    const issues = await getSyncHealth(A.members.ADMIN);
    expect(issues.map((i) => [i.provider, i.kind, i.canFix])).toEqual([
      ["GMAIL", "failing", true],
      ["HUBSPOT", "stale", true],
    ]);
  });

  it("is scoped to the viewer's organization", async () => {
    const issues = await getSyncHealth(B.members.OWNER);
    expect(issues.map((i) => i.provider)).toEqual(["PIPEDRIVE"]);
  });
});
