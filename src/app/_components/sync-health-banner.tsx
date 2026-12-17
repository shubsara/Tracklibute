import Link from "next/link";

import { describeSyncHealthIssue, type SyncHealthIssue } from "@/domain/integrations/sync-health";
import { log } from "@/lib/log";
import { contextFromIdentity } from "@/server/auth/resolve";
import type { SessionIdentity } from "@/server/auth/provider";
import { getSyncHealth } from "@/server/integrations/sync-health.service";

/**
 * Shown on every page when a sync is older than 2 hours, failing, or needs a
 * reconnect. Never breaks the page: any error renders nothing.
 */
async function loadBannerItems(identity: SessionIdentity): Promise<Array<SyncHealthIssue & { message: string }>> {
  try {
    const auth = await contextFromIdentity(identity);
    if (!auth) return [];
    const now = new Date();
    const issues = await getSyncHealth(auth, now);
    return issues.map((issue) => ({ ...issue, message: describeSyncHealthIssue(issue, now.getTime()) }));
  } catch (err) {
    log.warn("sync_health.banner_failed", { error: err instanceof Error ? err.name : "unknown" });
    return [];
  }
}

export async function SyncHealthBanner({ identity }: { identity: SessionIdentity }) {
  const issues = await loadBannerItems(identity);
  if (issues.length === 0) return null;
  return (
    <div role="status" className="border-b border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
      <div className="mx-auto max-w-6xl px-4 py-2 text-sm md:px-8">
        <ul className="space-y-1">
          {issues.map((issue) => (
            <li key={issue.provider}>
              {issue.message}{" "}
              {issue.canFix && (
                <Link href="/settings/integrations" className="font-medium underline">
                  {issue.kind === "reconnect" ? "Reconnect" : "Open integrations"}
                </Link>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
