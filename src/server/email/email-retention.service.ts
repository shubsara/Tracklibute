import "server-only";

import { getEnv } from "@/lib/env";
import { log } from "@/lib/log";
import { getAppDb } from "@/server/db/client";

const BATCH_SIZE = 2_000;
const MAX_BATCHES = 10;

/** Start of the window whose email bodies are kept, for messages synced now. */
export function emailBodyCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - getEnv().EMAIL_BODY_RETENTION_DAYS * 86_400_000);
}

/**
 * Clear the plain-text body of every stored email received before the
 * retention window (all organizations, connected or not). Bounded per call;
 * anything left over is cleared on the next scheduled run. Logs counts only.
 */
export async function purgeExpiredEmailBodies(opts: { batchSize?: number; maxBatches?: number } = {}): Promise<number> {
  const days = getEnv().EMAIL_BODY_RETENTION_DAYS;
  const batchSize = opts.batchSize ?? BATCH_SIZE;
  const maxBatches = opts.maxBatches ?? MAX_BATCHES;
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    const [row] = await getAppDb().$queryRaw<{ n: number }[]>`
      SELECT purge_expired_email_bodies(${days}::int, ${batchSize}::int) AS n`;
    const n = Number(row?.n ?? 0);
    total += n;
    if (n < batchSize) break;
  }
  if (total > 0) log.info("email.bodies_purged", { count: total, retentionDays: days });
  return total;
}
