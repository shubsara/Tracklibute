import { describe, expect, it } from "vitest";

import {
  assessSyncHealth,
  describeSyncHealthIssue,
  STALE_SYNC_AFTER_MS,
  type SyncHealthInput,
} from "@/domain/integrations/sync-health";

const NOW = new Date("2026-12-17T12:00:00Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);
const ME = "user-me";
const OTHER = "user-other";

function row(over: Partial<SyncHealthInput>): SyncHealthInput {
  return { provider: "HUBSPOT", status: "CONNECTED", ownerUserId: null, lastSyncedAt: minutesAgo(10), createdAt: minutesAgo(10_000), ...over };
}

describe("assessSyncHealth", () => {
  it("raises nothing for fresh syncs, pending, disconnected or calendar integrations", () => {
    const issues = assessSyncHealth(
      [
        row({}),
        row({ provider: "GMAIL", ownerUserId: ME, lastSyncedAt: minutesAgo(119) }),
        row({ provider: "PIPEDRIVE", status: "PENDING", lastSyncedAt: null }),
        row({ provider: "ZOHO_CRM", status: "DISCONNECTED", lastSyncedAt: minutesAgo(9_000) }),
        row({ provider: "GOOGLE_CALENDAR", ownerUserId: ME, status: "REAUTH_REQUIRED" }),
      ],
      { userId: ME, isAdmin: true },
      NOW,
    );
    expect(issues).toEqual([]);
  });

  it("flags a sync older than 2 hours as stale", () => {
    const [issue] = assessSyncHealth([row({ lastSyncedAt: minutesAgo(121) })], { userId: ME, isAdmin: true }, NOW);
    expect(issue).toMatchObject({ provider: "HUBSPOT", displayName: "HubSpot", kind: "stale", canFix: true });
    expect(STALE_SYNC_AFTER_MS).toBe(2 * 60 * 60 * 1000);
  });

  it("measures a never-synced integration from when it was connected", () => {
    const fresh = assessSyncHealth([row({ lastSyncedAt: null, createdAt: minutesAgo(30) })], { userId: ME, isAdmin: true }, NOW);
    expect(fresh).toEqual([]);
    const [old] = assessSyncHealth([row({ lastSyncedAt: null, createdAt: minutesAgo(180) })], { userId: ME, isAdmin: true }, NOW);
    expect(old).toMatchObject({ kind: "stale", lastSyncedAt: null });
  });

  it("flags expired tokens and failing syncs regardless of age, worst first", () => {
    const issues = assessSyncHealth(
      [
        row({ provider: "PIPEDRIVE", lastSyncedAt: minutesAgo(500) }),
        row({ provider: "HUBSPOT", status: "ERROR" }),
        row({ provider: "GMAIL", ownerUserId: ME, status: "REAUTH_REQUIRED" }),
      ],
      { userId: ME, isAdmin: false },
      NOW,
    );
    expect(issues.map((i) => [i.provider, i.kind])).toEqual([
      ["GMAIL", "reconnect"],
      ["HUBSPOT", "failing"],
      ["PIPEDRIVE", "stale"],
    ]);
  });

  it("only lets admins fix org-wide CRMs and only the owner fix a mailbox", () => {
    const member = assessSyncHealth(
      [row({ status: "ERROR" }), row({ provider: "GMAIL", ownerUserId: ME, status: "ERROR" })],
      { userId: ME, isAdmin: false },
      NOW,
    );
    expect(member.find((i) => i.provider === "HUBSPOT")?.canFix).toBe(false);
    expect(member.find((i) => i.provider === "GMAIL")?.canFix).toBe(true);
    const adminLookingAtSomeoneElsesMailbox = assessSyncHealth(
      [row({ provider: "GMAIL", ownerUserId: OTHER, status: "ERROR" })],
      { userId: ME, isAdmin: true },
      NOW,
    );
    expect(adminLookingAtSomeoneElsesMailbox[0]?.canFix).toBe(false);
  });
});

describe("describeSyncHealthIssue", () => {
  const base = { provider: "HUBSPOT" as const, displayName: "HubSpot", canFix: true };
  it("writes one plain sentence per issue", () => {
    expect(describeSyncHealthIssue({ ...base, kind: "reconnect", lastSyncedAt: null }, NOW.getTime())).toBe(
      "HubSpot needs to be reconnected, so its data has stopped updating.",
    );
    expect(describeSyncHealthIssue({ ...base, kind: "stale", lastSyncedAt: minutesAgo(180).toISOString() }, NOW.getTime())).toBe(
      "HubSpot data may be out of date: last synced 3 hours ago.",
    );
    expect(describeSyncHealthIssue({ ...base, kind: "failing", lastSyncedAt: minutesAgo(60 * 72).toISOString() }, NOW.getTime())).toBe(
      "HubSpot sync is failing (last synced 3 days ago).",
    );
  });

  it("tells people who can't fix it to ask an admin", () => {
    expect(describeSyncHealthIssue({ ...base, canFix: false, kind: "failing", lastSyncedAt: null }, NOW.getTime())).toBe(
      "HubSpot sync is failing (it has not finished a sync yet). Ask an admin to fix it.",
    );
  });
});
