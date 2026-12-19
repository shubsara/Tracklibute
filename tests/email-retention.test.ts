import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { disconnectAppDb } from "@/server/db/client";
import { purgeExpiredEmailBodies } from "@/server/email/email-retention.service";
import { getThread } from "@/server/email/email.service";
import { runGmailCronSync } from "@/server/integrations/gmail/gmail-cron.service";
import { syncGmailMailbox } from "@/server/integrations/gmail/gmail-sync.service";

import { type FakeGoogle, gmailMessage } from "./support/fake-google";
import { closeOwnerDb, createOrgFixture, ownerDb } from "./support/fixtures";
import { connectGmailFixture, daysAgo } from "./support/gmail-fixtures";
import { startFakeGoogleEnv } from "./support/google-env";

let google: FakeGoogle;
let n = 0;

beforeAll(async () => {
  google = await startFakeGoogleEnv();
});
afterAll(async () => {
  await google.stop();
  await disconnectAppDb();
  await closeOwnerDb();
});

async function setup() {
  const org = await createOrgFixture(`retention${n++}`);
  const auth = org.members.MEMBER;
  const address = `rep${n}-${org.slug}@acme.test`;
  const { integrationId } = await connectGmailFixture(google, auth, address);
  return { auth, address, integrationId, box: google.mailbox(address) };
}

const message = (integrationId: string, externalMessageId: string) =>
  ownerDb().emailMessage.findFirstOrThrow({ where: { integrationId, externalMessageId } });

describe("email body retention (30 days by default)", () => {
  it("never stores the body of a synced email older than the retention window", async () => {
    const { auth, address, integrationId, box } = await setup();
    box.add(gmailMessage({ id: "old", threadId: "T1", from: "b@buyer.io", to: address, subject: "Old", plain: "old body", date: daysAgo(45) }));
    box.add(gmailMessage({ id: "new", threadId: "T1", from: "b@buyer.io", to: address, subject: "Re: Old", plain: "new body", date: daysAgo(5) }));

    await syncGmailMailbox(auth, { trigger: "manual" });

    const old = await message(integrationId, "old");
    expect(old).toMatchObject({ bodyText: null, bodyTruncated: false, subject: "Old", fromEmail: "b@buyer.io" });
    expect(old.bodyPurgedAt).not.toBeNull();
    expect(await message(integrationId, "new")).toMatchObject({ bodyText: "new body", bodyPurgedAt: null });

    const thread = await getThread(auth, old.threadId);
    expect(thread.messages.map((m) => [m.subject, m.bodyText, m.bodyExpired])).toEqual([
      ["Old", null, true],
      ["Re: Old", "new body", false],
    ]);
  });

  it("clears stored bodies once they pass the window, across mailboxes, and keeps the rest", async () => {
    const a = await setup();
    const b = await setup();
    a.box.add(gmailMessage({ id: "a-recent", threadId: "TA", from: "x@buyer.io", to: a.address, plain: "keep me", date: daysAgo(3) }));
    b.box.add(gmailMessage({ id: "b-recent", threadId: "TB", from: "y@buyer.io", to: b.address, plain: "keep me too", date: daysAgo(3) }));
    await syncGmailMailbox(a.auth, { trigger: "manual" });
    await syncGmailMailbox(b.auth, { trigger: "manual" });

    // Age both messages past the window as if time had passed.
    await ownerDb().emailMessage.updateMany({
      where: { integrationId: { in: [a.integrationId, b.integrationId] } },
      data: { receivedAt: daysAgo(31) },
    });
    await ownerDb().emailMessage.update({
      where: { integrationId_externalMessageId: { integrationId: a.integrationId, externalMessageId: "a-recent" } },
      data: { receivedAt: daysAgo(29) },
    });

    expect(await purgeExpiredEmailBodies()).toBeGreaterThanOrEqual(1);
    expect(await message(a.integrationId, "a-recent")).toMatchObject({ bodyText: "keep me", bodyPurgedAt: null });
    const purged = await message(b.integrationId, "b-recent");
    expect(purged).toMatchObject({ bodyText: null, bodyTruncated: false, fromEmail: "y@buyer.io" });
    expect(purged.bodyPurgedAt).not.toBeNull();

    // Idempotent: nothing left to clear for these rows.
    await purgeExpiredEmailBodies();
    expect(await message(a.integrationId, "a-recent")).toMatchObject({ bodyText: "keep me" });
  });

  it("purges bodies kept after Gmail is disconnected", async () => {
    const { auth, address, integrationId, box } = await setup();
    box.add(gmailMessage({ id: "m", threadId: "T", from: "z@buyer.io", to: address, plain: "secret", date: daysAgo(2) }));
    await syncGmailMailbox(auth, { trigger: "manual" });
    await ownerDb().integration.update({ where: { id: integrationId }, data: { status: "DISCONNECTED", encryptedCredentials: null } });
    await ownerDb().emailMessage.updateMany({ where: { integrationId }, data: { receivedAt: daysAgo(40) } });

    await purgeExpiredEmailBodies();
    expect(await message(integrationId, "m")).toMatchObject({ bodyText: null });
  });

  it("runs as part of the Gmail cron and reports a count", async () => {
    const { auth, address, integrationId, box } = await setup();
    box.add(gmailMessage({ id: "c", threadId: "TC", from: "q@buyer.io", to: address, plain: "cron body", date: daysAgo(2) }));
    await syncGmailMailbox(auth, { trigger: "manual" });
    await ownerDb().emailMessage.updateMany({ where: { integrationId }, data: { receivedAt: daysAgo(35) } });

    const summary = await runGmailCronSync({ limit: 1, totalBudgetMs: 1 });
    expect(summary.bodiesPurged).toBeGreaterThanOrEqual(1);
    expect(await message(integrationId, "c")).toMatchObject({ bodyText: null });
  });

  it("does not let the runtime role clear recent bodies by asking for a 0-day window", async () => {
    const { auth, address, integrationId, box } = await setup();
    box.add(gmailMessage({ id: "fresh", threadId: "TF", from: "r@buyer.io", to: address, plain: "fresh", date: new Date(Date.now() - 3_600_000) }));
    await syncGmailMailbox(auth, { trigger: "manual" });
    const { getAppDb } = await import("@/server/db/client");
    await getAppDb().$queryRaw`SELECT purge_expired_email_bodies(0, 5000)`;
    expect(await message(integrationId, "fresh")).toMatchObject({ bodyText: "fresh" });
  });
});
