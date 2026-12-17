import { CRM_PROVIDER_META, isCrmProvider } from "@/domain/crm/providers";

import type { IntegrationProviderKey } from "./providers";

/** A sync older than this is "stale": scheduled syncs run every 15 to 30 minutes. */
export const STALE_SYNC_AFTER_MS = 2 * 60 * 60 * 1000;

export type SyncHealthIssueKind = "reconnect" | "failing" | "stale";

export interface SyncHealthInput {
  provider: IntegrationProviderKey;
  status: "PENDING" | "CONNECTED" | "ERROR" | "REAUTH_REQUIRED" | "DISCONNECTED";
  /** Org-wide integrations (a CRM) have no owner; a mailbox belongs to one user. */
  ownerUserId: string | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
}

export interface SyncHealthIssue {
  provider: IntegrationProviderKey;
  displayName: string;
  kind: SyncHealthIssueKind;
  /** Last completed sync, if any (ISO). */
  lastSyncedAt: string | null;
  /** Whether the viewer can fix it themselves (own mailbox, or an admin for a CRM). */
  canFix: boolean;
}

const DISPLAY: Partial<Record<IntegrationProviderKey, string>> = { GMAIL: "Gmail" };

function displayName(provider: IntegrationProviderKey): string {
  return isCrmProvider(provider) ? CRM_PROVIDER_META[provider].displayName : (DISPLAY[provider] ?? provider);
}

/**
 * Which of the viewer's integrations need attention, worst first. Pure:
 * the caller passes only integrations the viewer may see (org-wide ones plus
 * their own mailbox). Calendar (a placeholder), pending and disconnected
 * integrations never raise an issue.
 */
export function assessSyncHealth(
  rows: readonly SyncHealthInput[],
  viewer: { userId: string; isAdmin: boolean },
  now: Date = new Date(),
): SyncHealthIssue[] {
  const issues: SyncHealthIssue[] = [];
  for (const row of rows) {
    if (row.provider === "GOOGLE_CALENDAR") continue;
    let kind: SyncHealthIssueKind | null = null;
    if (row.status === "REAUTH_REQUIRED") kind = "reconnect";
    else if (row.status === "ERROR") kind = "failing";
    else if (row.status === "CONNECTED") {
      // Before the first completed sync, measure from when it was connected.
      const since = row.lastSyncedAt ?? row.createdAt;
      if (now.getTime() - since.getTime() > STALE_SYNC_AFTER_MS) kind = "stale";
    }
    if (!kind) continue;
    issues.push({
      provider: row.provider,
      displayName: displayName(row.provider),
      kind,
      lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
      canFix: row.ownerUserId === null ? viewer.isAdmin : row.ownerUserId === viewer.userId,
    });
  }
  const rank: Record<SyncHealthIssueKind, number> = { reconnect: 0, failing: 1, stale: 2 };
  return issues.sort((a, b) => rank[a.kind] - rank[b.kind] || a.displayName.localeCompare(b.displayName));
}

function ago(iso: string | null, now: number): string {
  if (!iso) return "it has not finished a sync yet";
  const hours = Math.floor((now - new Date(iso).getTime()) / 3_600_000);
  if (hours < 48) return `last synced ${hours} hour${hours === 1 ? "" : "s"} ago`;
  return `last synced ${Math.floor(hours / 24)} days ago`;
}

/** One plain sentence for the banner. */
export function describeSyncHealthIssue(issue: SyncHealthIssue, now: number = Date.now()): string {
  const fix = issue.canFix ? "" : " Ask an admin to fix it.";
  switch (issue.kind) {
    case "reconnect":
      return `${issue.displayName} needs to be reconnected, so its data has stopped updating.${fix}`;
    case "failing":
      return `${issue.displayName} sync is failing (${ago(issue.lastSyncedAt, now)}).${fix}`;
    case "stale":
      return `${issue.displayName} data may be out of date: ${ago(issue.lastSyncedAt, now)}.${fix}`;
  }
}
