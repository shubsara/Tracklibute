import "server-only";

import { type AuthContext, hasRole } from "@/domain/auth/auth-context";
import { assessSyncHealth, type SyncHealthIssue } from "@/domain/integrations/sync-health";
import { withOrgScope } from "@/server/db/org-scope";

/**
 * Integrations the viewer should know are stale, failing or need a
 * reconnect: org-wide integrations plus the viewer's own mailbox (never
 * another member's). Reads integration state only; no provider calls.
 */
export async function getSyncHealth(auth: AuthContext, now: Date = new Date()): Promise<SyncHealthIssue[]> {
  const rows = await withOrgScope(auth, (tx) =>
    tx.integration.findMany({
      where: {
        organizationId: auth.organizationId,
        status: { in: ["CONNECTED", "ERROR", "REAUTH_REQUIRED"] },
        OR: [{ ownerUserId: null }, { ownerUserId: auth.userId }],
      },
      select: { provider: true, status: true, ownerUserId: true, lastSyncedAt: true, createdAt: true },
    }),
  );
  return assessSyncHealth(rows, { userId: auth.userId, isAdmin: hasRole(auth, "ADMIN") }, now);
}
