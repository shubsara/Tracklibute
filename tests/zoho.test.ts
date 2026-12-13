import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { GET as zCallback } from "@/app/api/integrations/zoho/callback/route";
import { GET as zConnect } from "@/app/api/integrations/zoho/connect/route";
import { GET as zStatus } from "@/app/api/integrations/zoho/route";
import { POST as zSync } from "@/app/api/integrations/zoho/sync/route";
import type { AuthContext } from "@/domain/auth/auth-context";
import { syncCrm } from "@/server/crm/crm-sync.service";
import { disconnectAppDb } from "@/server/db/client";
import { loadIntegrationCredentials } from "@/server/integrations/integrations.service";
import { ZOHO_ALLOWED_REQUESTS } from "@/server/integrations/zoho/zoho.adapter";
import { isAllowedZohoAccountsServer, isAllowedZohoApiDomain } from "@/server/integrations/zoho/zoho.oauth";
import { runOpportunityHealth } from "@/server/opportunity-health/opportunity-health.service";

import { cookieFrom } from "./support/auth-flow";
import { connectPipedriveFixture, connectZohoFixture, startFakePipedriveEnv, startFakeZohoEnv, ZOHO_REDIRECT, ZOHO_TEST_SCOPES } from "./support/crm-env";
import type { FakePipedrive } from "./support/fake-pipedrive";
import type { FakeZoho } from "./support/fake-zoho";
import { closeOwnerDb, createOrgFixture, ownerDb } from "./support/fixtures";
import { installOpportunityHealth } from "./support/hubspot-fixtures";
import { authedRequest as req } from "./support/requests";

let z: FakeZoho;
let pd: FakePipedrive;
let n = 0;

beforeAll(async () => {
  pd = await startFakePipedriveEnv();
  z = await startFakeZohoEnv();
});
afterAll(async () => {
  await z.stop();
  await pd.stop();
  await disconnectAppDb();
  await closeOwnerDb();
});

const day = 86_400_000;
const date = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);
const zt = (offsetDays: number) => new Date(Date.now() + offsetDays * day).toISOString().replace(/\.\d{3}Z$/, "+00:00");

async function connect(admin: AuthContext, opts: { scope?: string | null; accountsServer?: string } = {}) {
  const start = await zConnect(req("/api/integrations/zoho/connect", admin));
  expect(start.status).toBe(302);
  const cb = z.authorize(start.headers.get("location")!, opts);
  return zCallback(req(cb, admin, { cookie: cookieFrom(start, "tl_oauth_zoho_crm")! }));
}
const row = (organizationId: string) => ownerDb().integration.findFirst({ where: { organizationId, provider: "ZOHO_CRM", ownerUserId: null } });

async function setup() {
  z.reset();
  const org = await createOrgFixture(`zo${n++}`);
  const admin = org.members.ADMIN;
  const { integrationId } = await connectZohoFixture(z, admin);
  return { org, admin, integrationId };
}
const deals = (integrationId: string) =>
  ownerDb().crmDeal.findMany({ where: { integrationId }, orderBy: { name: "asc" }, include: { contacts: true, companies: true } });

describe("Zoho CRM connect", () => {
  it("asks for READ scopes only, offline access, and a signed state", async () => {
    const o = await createOrgFixture("zauth");
    const res = await zConnect(req("/api/integrations/zoho/connect", o.members.ADMIN));
    const u = new URL(res.headers.get("location")!);
    expect(`${u.origin}${u.pathname}`).toBe(`${z.base}/oauth/v2/auth`);
    const scopes = u.searchParams.get("scope")!.split(",");
    expect([...scopes].sort()).toEqual(ZOHO_TEST_SCOPES);
    expect(scopes.every((s) => s.endsWith(".READ"))).toBe(true);
    expect(u.searchParams.get("access_type")).toBe("offline");
    expect(u.searchParams.get("redirect_uri")).toBe(ZOHO_REDIRECT);
    expect(res.headers.getSetCookie().join(";")).toMatch(/tl_oauth_zoho_crm=.*HttpOnly/);
  });

  it("connects: org id stored, data centre remembered, secrets never in a URL", async () => {
    const o = await createOrgFixture("zok");
    const res = await connect(o.members.ADMIN);
    expect(res.headers.get("location")).toBe("/settings/integrations?zoho=connected");
    const r = (await row(o.organizationId))!;
    expect(r).toMatchObject({ status: "CONNECTED", externalAccountId: z.orgId });
    expect(r.encryptedCredentials).not.toMatch(/1000\.z/);
    expect(await loadIntegrationCredentials(o.members.ADMIN, r.id)).toMatchObject({ accountsServer: z.base, apiDomain: z.base, orgId: z.orgId });
    expect(z.urls.some((url) => /1000\.z|fake-zoho-client-secret/.test(url))).toBe(false);
    expect(z.oauthBodies.at(-1)).toMatch(/client_secret=fake-zoho-client-secret/); // secret only in the form body
    const status = await (await zStatus(req("/api/integrations/zoho", o.members.VIEWER))).json();
    expect(status.data).toMatchObject({ provider: "ZOHO_CRM", accountId: z.orgId, activeCrm: "ZOHO_CRM" });
  });

  it("refuses a grant that includes a write scope", async () => {
    const o = await createOrgFixture("zwrite");
    const res = await connect(o.members.ADMIN, { scope: [...ZOHO_TEST_SCOPES, "ZohoCRM.modules.deals.ALL"].join(",") });
    expect(res.headers.get("location")).toBe("/settings/integrations?zoho=permissions");
    expect((await row(o.organizationId))?.status ?? "NONE").not.toBe("CONNECTED");
  });

  it("refuses a sign-in returned from an unknown data centre", async () => {
    const o = await createOrgFixture("zdc");
    const res = await connect(o.members.ADMIN, { accountsServer: "https://accounts.zoho.evil.example" });
    expect(res.headers.get("location")).toBe("/settings/integrations?zoho=permissions");
    expect((await row(o.organizationId))?.status ?? "NONE").not.toBe("CONNECTED");
  });

  it("treats Zoho's HTTP-200 error body as a failure", async () => {
    const o = await createOrgFixture("z200");
    z.tokenError200 = "invalid_code";
    try {
      const res = await connect(o.members.ADMIN);
      expect(res.headers.get("location")).toBe("/settings/integrations?zoho=permissions");
    } finally {
      z.tokenError200 = null;
    }
    expect((await row(o.organizationId))?.status ?? "NONE").not.toBe("CONNECTED");
  });

  it("one CRM per organization: Zoho can't connect while Pipedrive is connected", async () => {
    const o = await createOrgFixture("zconflict");
    await connectPipedriveFixture(pd, o.members.ADMIN, "4242");
    const res = await zConnect(req("/api/integrations/zoho/connect", o.members.ADMIN));
    expect(res.status).toBe(409);
    expect((await res.json()).error.message).toMatch(/Pipedrive is already connected/);
  });

  it("only accepts real Zoho data centres, and an API domain from the same one", () => {
    expect(isAllowedZohoAccountsServer("https://accounts.zoho.in")).toBe(true);
    expect(isAllowedZohoAccountsServer("https://accounts.zoho.eu")).toBe(true);
    expect(isAllowedZohoAccountsServer("https://accounts.zoho.in.evil.com")).toBe(false);
    expect(isAllowedZohoApiDomain("https://www.zohoapis.in", "https://accounts.zoho.in")).toBe(true);
    expect(isAllowedZohoApiDomain("https://www.zohoapis.com", "https://accounts.zoho.in")).toBe(false);
    expect(isAllowedZohoApiDomain("https://evil.example", "https://accounts.zoho.com")).toBe(false);
  });
});

describe("Zoho CRM sync", () => {
  it("mirrors owners, pipeline stages, open/won/lost deals, contacts, accounts and next activity; read-only", async () => {
    const { org, admin, integrationId } = await setup();
    const owner = z.addUser("Mem Ber", org.members.MEMBER.email.toUpperCase());
    z.addUser("Old Rep", "old@elsewhere.test", "disabled");
    const contact = z.addContact("pat@buyer.in");
    const account = z.addAccount("Buyer Pvt Ltd", "www.buyer.in");
    const open = z.addDeal({
      Deal_Name: "Buyer expansion",
      Amount: 500000,
      Stage: "Negotiation/Review",
      Owner: { id: owner.id, name: owner.full_name },
      Closing_Date: date(20),
      Last_Activity_Time: zt(-2),
      Contact_Name: { id: contact.id, name: "Pat Buyer" },
      Account_Name: { id: account.id, name: account.Account_Name },
    });
    z.tasks.push({ What_Id: open.id, Due_Date: date(4), Status: "Not Started" }, { What_Id: open.id, Due_Date: date(1), Status: "Completed" });
    z.events.push({ What_Id: open.id, Start_DateTime: zt(2) });
    z.addDeal({ Deal_Name: "Won deal", Stage: "Closed Won" });
    z.addDeal({ Deal_Name: "Lost deal", Stage: "Closed Lost" });

    const r = await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(r).toMatchObject({ provider: "ZOHO_CRM", mode: "full", outcome: "completed", dealsUpserted: 3, contactsUpserted: 1, companiesUpserted: 1, ownersUpserted: 2, ownersAutoMapped: 1 });

    const rows = await deals(integrationId);
    expect(rows.map((d) => [d.name, d.isClosed])).toEqual([
      ["Buyer expansion", false],
      ["Lost deal", true],
      ["Won deal", true],
    ]);
    const o = rows[0]!;
    expect(o.amount?.toFixed(2)).toBe("500000.00");
    expect(o.currency).toBe("INR"); // org currency when the deal has none
    expect(o.contacts).toHaveLength(1);
    expect(o.companies).toHaveLength(1);
    // Earliest of the open task (in 4 days) and the event (in 2 days); the completed task is ignored.
    expect(o.nextActivityAt?.toISOString().slice(0, 10)).toBe(date(2));
    expect(o.crmLastActivityAt).not.toBeNull();
    expect(await ownerDb().crmPipelineStage.count({ where: { integrationId } })).toBe(4);
    expect((await ownerDb().crmCompany.findFirstOrThrow({ where: { integrationId } })).domain).toBe("buyer.in");
    expect(z.coqlQueries.every((q) => /^select /.test(q))).toBe(true);
    expect(z.coqlQueries.some((q) => /What_Id in \(/.test(q))).toBe(true);
    expect(z.writeRequests()).toEqual([]);
    expect(z.unexpected).toEqual([]);
  });

  it("falls back to one COQL query per deal when `What_Id in (...)` is rejected", async () => {
    const { admin, integrationId } = await setup();
    z.coqlMode = "no_in";
    const d = z.addDeal({ Deal_Name: "Fallback" });
    z.tasks.push({ What_Id: d.id, Due_Date: date(5), Status: "In Progress" });
    await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(z.coqlQueries.some((q) => q.includes(`What_Id = ${d.id}`))).toBe(true);
    const [row1] = await deals(integrationId);
    expect(row1!.nextActivityAt?.toISOString().slice(0, 10)).toBe(date(5));
  });

  it("keeps syncing when COQL is not permitted (next activity stays unknown)", async () => {
    const { admin, integrationId } = await setup();
    z.coqlMode = "off";
    z.addDeal({ Deal_Name: "No COQL" });
    const r = await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(r.outcome).toBe("completed");
    const [row1] = await deals(integrationId);
    expect(row1!.nextActivityAt).toBeNull();
  });

  it("editions without pipelines: stages come from the Stage picklist", async () => {
    const { admin, integrationId } = await setup();
    z.pipelinesEnabled = false;
    z.addDeal({ Deal_Name: "Picklist won", Stage: "Closed Won", Pipeline: null });
    z.addDeal({ Deal_Name: "Picklist open", Stage: "Qualification", Pipeline: null });
    await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(await ownerDb().crmPipelineStage.count({ where: { integrationId } })).toBe(4);
    const rows = await deals(integrationId);
    expect(rows.map((d) => [d.name, d.isClosed])).toEqual([
      ["Picklist open", false],
      ["Picklist won", true],
    ]);
  });

  it("incremental sync uses If-Modified-Since and handles 'nothing changed' (304)", async () => {
    const { admin, integrationId } = await setup();
    const d = z.addDeal({ Deal_Name: "Original" }, Date.now() - 3 * day);
    await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    const before = z.statuses.length;
    const quiet = await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(quiet).toMatchObject({ mode: "incremental", outcome: "completed", dealsUpserted: 0 });
    expect(z.statuses.slice(before)).toContain("304 /crm/v8/Deals");
    z.touchDeal(d.id, { Deal_Name: "Renamed", Stage: "Closed Lost" });
    const r = await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(r).toMatchObject({ mode: "incremental", outcome: "completed" });
    const [row1] = await deals(integrationId);
    expect(row1).toMatchObject({ name: "Renamed", isClosed: true });
  });

  it("pages past 2,000 records with page_token", async () => {
    const { admin, integrationId } = await setup();
    z.pageSize = 200;
    z.coqlMode = "off"; // keep the test fast
    for (let i = 0; i < 2100; i++) z.addDeal({ Deal_Name: `Bulk ${i}` });
    const r = await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    expect(r).toMatchObject({ outcome: "completed", dealsUpserted: 2100 });
    expect(await ownerDb().crmDeal.count({ where: { integrationId } })).toBe(2100);
    expect(z.urls.some((u) => u.includes("page_token=tok11"))).toBe(true);
  }, 60_000);

  it("refreshes an expired token at the account's own data centre", async () => {
    const { admin } = await setup();
    await connectZohoFixture(z, admin, { expiresInSeconds: 1 });
    z.addDeal({ Deal_Name: "After refresh" });
    expect((await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" })).outcome).toBe("completed");
    expect(z.oauthBodies.at(-1)).toMatch(/grant_type=refresh_token/);
  });

  it("revoked access marks the connection for reconnection", async () => {
    const { org, admin } = await setup();
    z.revokeAll();
    await expect(syncCrm(admin, "ZOHO_CRM", { trigger: "manual" })).rejects.toThrow(/Zoho CRM access was revoked/);
    expect((await row(org.organizationId))!.status).toBe("REAUTH_REQUIRED");
  });

  it("the allow-list only contains reads (COQL is a read-only POST)", () => {
    for (const r of Object.values(ZOHO_ALLOWED_REQUESTS)) {
      expect(r.method === "GET" || r.endpoint === "coql.query").toBe(true);
    }
  });

  it("manual sync route requires ADMIN", async () => {
    const { org, admin } = await setup();
    z.addDeal({ Deal_Name: "Via route" });
    expect((await zSync(req("/api/integrations/zoho/sync", org.members.MEMBER, { method: "POST" }))).status).toBe(403);
    const res = await zSync(req("/api/integrations/zoho/sync", admin, { method: "POST" }));
    expect((await res.json()).data).toMatchObject({ provider: "ZOHO_CRM", dealsUpserted: 1 });
  });
});

describe("Opportunity Health on Zoho deals", () => {
  it("evaluates open deals only and flags an overdue closing date", async () => {
    const { org, admin, integrationId } = await setup();
    await installOpportunityHealth(org.organizationId);
    const overdue = z.addDeal({ Deal_Name: "Overdue", Closing_Date: date(-3) });
    const fresh = z.addDeal({ Deal_Name: "Fresh", Closing_Date: date(30) });
    z.tasks.push({ What_Id: overdue.id, Due_Date: date(2), Status: "Not Started" }, { What_Id: fresh.id, Due_Date: date(2), Status: "Not Started" });
    z.addDeal({ Deal_Name: "Won", Stage: "Closed Won" });
    await syncCrm(admin, "ZOHO_CRM", { trigger: "manual" });
    const r = await runOpportunityHealth(admin, { trigger: "cron" });
    expect(r.dealsEvaluated).toBe(2);
    const rows = await ownerDb().crmDeal.findMany({ where: { integrationId }, include: { health: true } });
    const state = Object.fromEntries(rows.map((d) => [d.name, d.health?.state ?? null]));
    expect(state.Won).toBeNull();
    expect(state.Overdue).toBe("AT_RISK");
  });
});
