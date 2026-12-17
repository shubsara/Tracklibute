import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";

import { getEnv } from "@/lib/env";
import { ServiceUnavailableError, UnauthenticatedError } from "@/lib/errors";

const digest = (value: string) => createHmac("sha256", "cron").update(value).digest();

/**
 * Constant-time check of `Authorization: Bearer <secret>` against every
 * configured secret (lengths are hidden via HMAC). Throws 503 when none is
 * configured and 401 when the presented value matches none of them.
 */
export function verifyBearerAgainst(headers: Headers, secrets: ReadonlyArray<string | undefined>, notConfigured: string): void {
  const configured = secrets.filter((s): s is string => typeof s === "string" && s.length > 0);
  if (configured.length === 0) throw new ServiceUnavailableError(notConfigured);
  const presented = (headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = digest(presented);
  // Compare against every secret (no early exit) so timing doesn't reveal which matched.
  let ok = false;
  for (const secret of configured) ok = timingSafeEqual(a, digest(secret)) || ok;
  if (!presented || !ok) throw new UnauthenticatedError("Invalid cron credentials");
}

/**
 * `Authorization: Bearer $CRON_SECRET` for the internal cron endpoints
 * (CRM sync, HubSpot sync, Opportunity Health). This is also the header a
 * Vercel Cron Job sends when CRON_SECRET is set.
 */
export function verifyCronBearer(headers: Headers): void {
  verifyBearerAgainst(headers, [getEnv().CRON_SECRET], "Cron endpoints are not configured (CRON_SECRET)");
}
