import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { POST as crmCron } from "@/app/api/internal/cron/crm-sync/route";
import { GET as pdCallback } from "@/app/api/integrations/pipedrive/callback/route";
import { GET as pdConnect } from "@/app/api/integrations/pipedrive/connect/route";
import { DELETE as pdDisconnect, GET as pdStatus } from "@/app/api/integrations/pipedrive/route";
import { POST as pdSync } from "@/app/api/integrations/pipedrive/sync/route";
import type { AuthContext } from "@/domain/auth/auth-context";
import { syncCrm } from "@/server/crm/crm-sync.service";
import { disconnectAppDb } from "@/server/db/client";
import { loadIntegrationCredentials } from "@/server/integrations/integrations.service";
import { PIPEDRIVE_ALLOWED_REQUESTS } from "@/server/integrations/pipedrive/pipedrive.adapter";
import { runOpportunityHealth } from "@/server/opportunity-health/opportunity-health.service";

import { cookieFrom } from "./support/auth-flow";
import { CRM_CRON_SECRET, connectPipedriveFixture, PIPEDRIVE_REDIRECT, startFakePipedriveEnv } from "./support/crm-env";
import type { FakePipedrive } from "./support/fake-pipedrive";
import { closeOwnerDb, createOrgFixture, ownerDb } from "./support/fixtures";
import { connectHubSpotFixture, installOpportunityHealth } from "./support/hubspot-fixtures";
import { startFakeHubSpotEnv } from "./support/hubspot-env";
import type { FakeHubSpot } from "./support/fake-hubspot";
import { authedRequest as req } from "./support/requests";

let pd: FakePipedrive;
let hubspot: FakeHubSpot;
let n = 0;

beforeAll(async () => {
  hubspot = await startFakeHubSpotEnv();
  pd = await startFakePipedriveEnv();
});
afterAll(async () => {
  await pd.stop();
  await hubspot.stop();
  await disconnectAppDb();
  await closeOwnerDb();
});

const day = 86_400_000;
const date = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);
const rfc = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().replace(/\.\d{3}Z$/, "Z");

async function connect(admin: AuthContext, opts: { scopes?: string[]; companyId?: string; tamperState?: boolean } = {}) {
  const start = await pdConnect(req("/api/integrations/pipedrive/connect", admin));
  expect(start.status).toBe(302);
  let cb = pd.authorize(start.headers.get("location")!, { scopes: opts.scopes, companyId: opts.companyId });
  if (opts.tamperState) cb = cb.replace(/state=[^&]+/, "state=forged");
  return pdCallback(req(cb, admin, { cookie: cookieFrom(start, "tl_oauth_pipedrive")! }));
}
const row = (organizationId: string) => ownerDb().integration.findFirst({ where: { organizationId, provider: "PIPEDRIVE", ownerUserId: null } });

async function setup() {
  pd.reset();
  const org = await createOrgFixture(`pd${n++}`);
  const admin = org.members.ADMIN;
  const { integrationId } = await connectPipedriveFixture(pd, admin, `77${n}`);
  return { org, admin, integrationId };
}
const deals = (integrationId: string) =>
  ownerDb().crmDeal.findMany({ where: { integrationId }, orderBy: { name: "asc" }, include: { contacts: true, companies: true } });

describe("Pipedrive connect", () => {
  it("sends the admin to Pipedrive's consent page with a signed, user-bound state", async () => {
    const o = await createOrgFixture("pdauth");
    const res = await pdConnect(req("/api/integrations/pipedrive/connect", o.members.ADMIN));
    const u = new URL(res.headers.get("location")!);
    expect(`${u.origin}${u.pathname}`).toBe(`${pd.base}/oauth/authorize`);
    expect(u.searchParams.get("redirect_uri")).toBe(PIPEDRIVE_REDIRECT);
    expect(u.searchParams.get("state")).toMatch(/.{20,}/);
    expect(res.headers.getSetCookie().join(";")).toMatch(/tl_oauth_pipedrive=.*HttpOnly/);
    expect((await pdConnect(req("/api/integrations/pipedrive/connect", o.members.MEMBER))).status).toBe(403);
  });

  it("connects read-only: company id stored, credentials encrypted, no secret in any URL", async () => {
    const o = await createOrgFixture("pdok");
    const res = await connect(o.members.ADMIN, { companyId: "9123" });
    expect(res.headers.get("location")).toBe("/settings/integrations?pipedrive=connected");
    const r = (await row(o.organizationId))!;
    expect(r).toMatchObject({ status: "CONNECTED", externalAccountId: "9123", connectedByUserId: o.members.ADMIN.userId });
    expect(r.encryptedCredentials).not.toMatch(/pdat-|pdrt-/);
    const creds = await loadIntegrationCredentials(o.members.ADMIN, r.id);
    expect(creds).toMatchObject({ apiDomain: pd.base, companyId: "9123" });
    expect(pd.urls.some((url) => /pdat-|pdrt-|pdcode-|fake-pipedrive-client-secret/.test(url))).toBe(false);
    const status = await (await pdStatus(req("/api/integrations/pipedrive", o.members.VIEWER))).json();
    expect(status.data).toMatchObject({ provider: "PIPEDRIVE", status: "CONNECTED", accountId: "9123", activeCrm: "PIPEDRIVE" });
    expect(JSON.stringify(status)).not.toMatch(/pdat-|pdrt-/);
  });

  it("refuses an app that was registered with write scopes; nothing is connected", async () => {
    const o = await createOrgFixture("pdwrite");
    const res = await connect(o.members.ADMIN, { scopes: ["base", "deals:full", "contacts:read", "activities:read", "users:read"] });
    expect(res.headers.get("location")).toBe("/settings/integrations?pipedrive=permissions");
    expect((await row(o.organizationId))?.status ?? "NONE").not.toBe("CONNECTED");
  });

  it("refuses a missing read scope", async () => {
    const o = await createOrgFixture("pdmiss");
    const res = await connect(o.members.ADMIN, { scopes: ["base", "deals:read"] });
    expect(res.headers.get("location")).toBe("/settings/integrations?pipedrive=permissions");
  });

  it("never sends a token to a host that is not a pipedrive.com company domain", async () => {
    const o = await createOrgFixture("pddomain");
    pd.tokenResponseExtra = { api_domain: "https://evil.example.com" };
    try {
      const res = await connect(o.members.ADMIN);
      expect(res.headers.get("location")).toBe("/settings/integrations?pipedrive=connect_failed");
    } finally {
      pd.tokenResponseExtra = {};
    }
    expect((await row(o.organizationId))?.status ?? "NONE").not.toBe("CONNECTED");
  });

  it("rejects a forged state", async () => {
    const o = await createOrgFixture("pdstate");
    const res = await connect(o.members.ADMIN, { tamperState: true });
    expect(res.headers.get("location")).toBe("/settings/integrations?pipedrive=invalid_state");
  });

  it("one CRM per organization: Pipedrive can't connect while HubSpot is connected", async () => {
    const o = await createOrgFixture("pdconflict");
    await connectHubSpotFixture(hubspot, o.members.ADMIN, "31337");
    const res = await pdConnect(req("/api/integrations/pipedrive/connect", o.members.ADMIN));
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/HubSpot is already connected/);
  });

  it("disconnect wipes credentials and the CRM mirror", async () => {
    const { org, admin, integrationId } = await setup();
    pd.addDeal({ title: "To be wiped" });
    await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    expect(await ownerDb().crmDeal.count({ where: { integrationId } })).toBe(1);
    expect((await pdDisconnect(req("/api/integrations/pipedrive", org.members.MEMBER, { method: "DELETE" }))).status).toBe(403);
    expect((await pdDisconnect(req("/api/integrations/pipedrive", admin, { method: "DELETE" }))).status).toBe(200);
    expect(await ownerDb().crmDeal.count({ where: { integrationId } })).toBe(0);
    const r = (await row(org.organizationId))!;
    expect(r.status).toBe("DISCONNECTED");
    expect(r.encryptedCredentials).toBeNull();
  });
});

describe("Pipedrive sync", () => {
  it("mirrors owners, stages, open/won/lost deals, persons and organizations; read-only", async () => {
    const { org, admin, integrationId } = await setup();
    const owner = pd.addUser("Mem Ber", org.members.MEMBER.email.toUpperCase());
    pd.addUser("Gone User", "gone@elsewhere.test", false);
    const person = pd.addPerson("pat@buyer.io");
    const company = pd.addOrganization("Buyer Pvt Ltd", "https://www.buyer.io");
    const done = pd.addActivity({ deal_id: null, done: true, marked_as_done_time: "2026-12-01 10:00:00" });
    pd.addDeal({
      title: "Buyer expansion",
      value: 250000,
      owner_id: owner.id,
      person_id: person.id,
      org_id: company.id,
      stage_id: 12,
      expected_close_date: date(20),
      next_activity_date: date(3),
      last_activity_id: done.id,
      last_outgoing_mail_time: rfc(-2),
    });
    pd.addDeal({ title: "Won deal", status: "won", won_time: rfc(-1) });
    pd.addDeal({ title: "Lost deal", status: "lost", lost_time: rfc(-5) });

    const r = await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    expect(r).toMatchObject({ provider: "PIPEDRIVE", mode: "full", outcome: "completed", dealsUpserted: 3, contactsUpserted: 1, companiesUpserted: 1, ownersUpserted: 2, ownersAutoMapped: 1 });

    const rows = await deals(integrationId);
    expect(rows.map((d) => [d.name, d.isClosed])).toEqual([
      ["Buyer expansion", false],
      ["Lost deal", true],
      ["Won deal", true],
    ]);
    const open = rows[0]!;
    expect(open.amount?.toFixed(2)).toBe("250000.00");
    expect(open.currency).toBe("INR");
    expect(open.contacts).toHaveLength(1);
    expect(open.companies).toHaveLength(1);
    expect(open.nextActivityAt?.toISOString().slice(0, 10)).toBe(date(3));
    expect(open.crmLastContactedAt).not.toBeNull();
    expect(open.crmLastActivityAt!.getTime()).toBeGreaterThanOrEqual(Date.parse("2026-12-01T10:00:00Z"));
    expect((await ownerDb().crmCompany.findFirstOrThrow({ where: { integrationId } })).domain).toBe("buyer.io");
    expect(await ownerDb().crmContact.findMany({ where: { integrationId }, select: { email: true } })).toEqual([{ email: "pat@buyer.io" }]);
    expect(await ownerDb().crmPipelineStage.count({ where: { integrationId } })).toBe(2);
    expect(pd.writeRequests()).toEqual([]);
    expect(pd.unexpected).toEqual([]);
  });

  it("a CRM without a full contact listing never archives its contacts on a full pass", async () => {
    const { admin, integrationId } = await setup();
    const person = pd.addPerson("kim@buyer.io");
    pd.addDeal({ title: "Linked", person_id: person.id });
    await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    const r = await syncCrm(admin, "PIPEDRIVE", { trigger: "manual", forceFull: true });
    expect(r).toMatchObject({ mode: "full", outcome: "completed", contactsArchived: 0 });
    expect((await ownerDb().crmContact.findFirstOrThrow({ where: { integrationId } })).archivedAt).toBeNull();
  });

  it("incremental sync picks up only changed deals via updated_since", async () => {
    const { admin, integrationId } = await setup();
    const d = pd.addDeal({ title: "Original" }, Date.now() - 3 * day);
    await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    pd.touchDeal(d.id, { title: "Renamed", status: "won", won_time: rfc(0) });
    const before = pd.urls.length;
    const r = await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    expect(r).toMatchObject({ mode: "incremental", outcome: "completed" });
    expect(pd.urls.slice(before).some((u) => u.startsWith("/api/v2/deals?") && /updated_since=\d{4}-\d{2}-\d{2}T\d{2}%3A\d{2}%3A\d{2}Z/.test(u))).toBe(true);
    const [row1] = await deals(integrationId);
    expect(row1).toMatchObject({ name: "Renamed", isClosed: true });
  });

  it("pages through large accounts with cursors", async () => {
    const { admin, integrationId } = await setup();
    pd.pageSize = 50;
    for (let i = 0; i < 120; i++) pd.addDeal({ title: `Bulk ${i}` });
    const r = await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    expect(r).toMatchObject({ outcome: "completed", dealsUpserted: 120 });
    expect(await ownerDb().crmDeal.count({ where: { integrationId } })).toBe(120);
  });

  it("refreshes an expired access token and stores the new one encrypted", async () => {
    const { admin, integrationId } = await setup();
    await connectPipedriveFixture(pd, admin, "8800", { expiresInSeconds: 1 });
    pd.addDeal({ title: "After refresh" });
    const r = await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    expect(r.outcome).toBe("completed");
    expect(pd.requests).toContain("POST /oauth/token");
    expect(pd.oauthBodies.at(-1)).toMatch(/grant_type=refresh_token/);
    const creds = await loadIntegrationCredentials(admin, integrationId);
    expect((creds as { expiresAt: number }).expiresAt).toBeGreaterThan(Date.now() + 30 * 60_000);
  });

  it("revoked access marks the connection for reconnection", async () => {
    const { org, admin } = await setup();
    pd.revokeAll();
    await expect(syncCrm(admin, "PIPEDRIVE", { trigger: "manual" })).rejects.toThrow(/Pipedrive access was revoked/);
    expect((await row(org.organizationId))!.status).toBe("REAUTH_REQUIRED");
  });

  it("the allow-list only contains reads", () => {
    for (const r of Object.values(PIPEDRIVE_ALLOWED_REQUESTS)) expect(r.method).toBe("GET");
  });

  it("manual sync route and the shared CRM cron both drive Pipedrive", async () => {
    const { org, admin, integrationId } = await setup();
    pd.addDeal({ title: "Via route" });
    expect((await pdSync(req("/api/integrations/pipedrive/sync", org.members.MEMBER, { method: "POST" }))).status).toBe(403);
    const res = await pdSync(req("/api/integrations/pipedrive/sync", admin, { method: "POST" }));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ provider: "PIPEDRIVE", dealsUpserted: 1 });

    // Other files leave CONNECTED CRMs behind with dead fake tokens: retire them.
    await ownerDb().integration.updateMany({ where: { provider: { in: ["HUBSPOT", "PIPEDRIVE", "ZOHO_CRM"] }, status: "CONNECTED", id: { not: integrationId } }, data: { status: "DISCONNECTED" } });
    expect((await crmCron(new Request("http://localhost/api/internal/cron/crm-sync", { method: "POST" }))).status).toBe(401);
    pd.addDeal({ title: "Via cron" });
    await ownerDb().integration.update({ where: { id: integrationId }, data: { fullSyncedAt: null, syncCursor: null } });
    const cron = await crmCron(new Request("http://localhost/api/internal/cron/crm-sync", { method: "POST", headers: { authorization: `Bearer ${CRM_CRON_SECRET}` } }));
    expect(cron.status).toBe(200);
    expect(await ownerDb().crmDeal.count({ where: { integrationId } })).toBe(2);
  });
});

describe("Opportunity Health on Pipedrive deals", () => {
  it("evaluates open deals only and flags an overdue close date", async () => {
    const { org, admin, integrationId } = await setup();
    await installOpportunityHealth(org.organizationId);
    pd.addDeal({ title: "Overdue", expected_close_date: date(-3), next_activity_date: date(2) });
    pd.addDeal({ title: "Fresh", expected_close_date: date(30), next_activity_date: date(2) });
    pd.addDeal({ title: "Won", status: "won", won_time: rfc(-1) });
    await syncCrm(admin, "PIPEDRIVE", { trigger: "manual" });
    const before = pd.requests.length;
    const r = await runOpportunityHealth(admin, { trigger: "cron" });
    expect(pd.requests.length).toBe(before); // health reads the mirror, never the CRM
    expect(r.dealsEvaluated).toBe(2);
    const rows = await ownerDb().crmDeal.findMany({ where: { integrationId }, include: { health: true } });
    const state = Object.fromEntries(rows.map((d) => [d.name, d.health?.state ?? null]));
    expect(state.Won).toBeNull();
    expect(state.Overdue).toBe("AT_RISK");
  });
});
