import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// `after()` needs a live Next.js request scope. Here it runs the task and keeps
// its promise, so the test can wait for the background run like Vercel does.
const pending = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (task: Promise<unknown> | (() => unknown)) => {
      pending.push(Promise.resolve(typeof task === "function" ? task() : task));
    },
  };
});

import { POST as crmCron } from "@/app/api/internal/cron/crm-sync/route";
import { disconnectAppDb } from "@/server/db/client";

import type { FakeHubSpot } from "./support/fake-hubspot";
import { closeOwnerDb, createOrgFixture, ownerDb } from "./support/fixtures";
import { connectHubSpotFixture } from "./support/hubspot-fixtures";
import { SPEC03_CRON_SECRET, startFakeHubSpotEnv } from "./support/hubspot-env";

let hubspot: FakeHubSpot;
beforeAll(async () => {
  hubspot = await startFakeHubSpotEnv();
});
afterAll(async () => {
  await hubspot.stop();
  await disconnectAppDb();
  await closeOwnerDb();
});

const call = (auth?: string) =>
  crmCron(
    new Request("http://localhost/api/internal/cron/crm-sync?background=1", {
      method: "POST",
      headers: auth ? { authorization: auth } : {},
    }),
  );

async function connectedPortal(slug: string) {
  hubspot.deals.clear();
  const org = await createOrgFixture(slug);
  const { integrationId } = await connectHubSpotFixture(hubspot, org.members.ADMIN, `77${slug.length}`);
  // Other files leave CONNECTED CRMs behind with dead fake tokens: retire them.
  await ownerDb().integration.updateMany({
    where: { provider: { in: ["HUBSPOT", "PIPEDRIVE", "ZOHO_CRM"] }, status: "CONNECTED", id: { not: integrationId } },
    data: { status: "DISCONNECTED" },
  });
  return integrationId;
}

describe("crm-sync cron in background mode (?background=1)", () => {
  it("refuses a bad secret and starts no background work", async () => {
    pending.length = 0;
    expect((await call()).status).toBe(401);
    expect((await call("Bearer nope")).status).toBe(401);
    expect(pending).toHaveLength(0);
  });

  it("answers 202 at once, then the background run syncs and records the result in the database", async () => {
    pending.length = 0;
    const integrationId = await connectedPortal("cronbg1");
    hubspot.addDeal({ dealname: "Background deal" });

    const res = await call(`Bearer ${SPEC03_CRON_SECRET}`);
    expect(res.status).toBe(202);
    expect((await res.json()).data).toEqual({ accepted: true, job: "crm-sync", mode: "background" });
    expect(pending).toHaveLength(1);

    await Promise.all(pending);
    const row = await ownerDb().integration.findUniqueOrThrow({ where: { id: integrationId } });
    expect(row.lastSyncedAt).not.toBeNull();
    expect(row.syncLeaseExpiresAt === null || row.syncLeaseExpiresAt <= new Date()).toBe(true);
    expect(await ownerDb().crmDeal.count({ where: { integrationId, name: "Background deal" } })).toBe(1);
    const audit = await ownerDb().auditLog.findFirst({ where: { entityId: integrationId, event: "hubspot.sync_completed" } });
    expect(audit?.actorType).toBe("SYSTEM");
  });

  it("two overlapping runs (cron-job.org plus the GitHub backup) do not double-sync", async () => {
    pending.length = 0;
    const integrationId = await connectedPortal("cronbg22");
    hubspot.addDeal({ dealname: "Once only" });

    const [a, b] = await Promise.all([call(`Bearer ${SPEC03_CRON_SECRET}`), call(`Bearer ${SPEC03_CRON_SECRET}`)]);
    expect([a.status, b.status]).toEqual([202, 202]);
    await Promise.all(pending);

    expect(await ownerDb().crmDeal.count({ where: { integrationId, name: "Once only" } })).toBe(1);
    const completed = await ownerDb().auditLog.count({ where: { entityId: integrationId, event: "hubspot.sync_completed" } });
    expect(completed).toBe(1);
    const row = await ownerDb().integration.findUniqueOrThrow({ where: { id: integrationId } });
    expect(row.lastSyncedAt).not.toBeNull();
  });
});
