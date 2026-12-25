import { z } from "zod";

const optionalNonEmpty = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== "" ? v.trim() : undefined));

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  CREDENTIALS_ENCRYPTION_KEY: z
    .string()
    .refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes, base64-encoded"),
  // Keys session-token hashing (HMAC), dev token signing and OAuth state cookies.
  SESSION_SECRET: z.string().min(32, "must be at least 32 characters"),
  DEV_AUTH_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),

  // Google (sign-in + Gmail). Optional so the app boots without them; features
  // that need them fail with a clear "not configured" error.
  GOOGLE_CLIENT_ID: optionalNonEmpty,
  GOOGLE_CLIENT_SECRET: optionalNonEmpty,
  GOOGLE_REDIRECT_URI: optionalNonEmpty.pipe(z.url().optional()),
  GMAIL_REDIRECT_URI: optionalNonEmpty.pipe(z.url().optional()),
  GMAIL_SYNC_CRON_SECRET: optionalNonEmpty.pipe(z.string().min(32).optional()),
  GMAIL_SYNC_LOOKBACK_DAYS: z.coerce.number().int().min(1).max(365).default(90),
  // Client-side pacing of Gmail API quota units per second per mailbox.
  // Google allows 6,000 units/min/user (= 100/s); 80 leaves headroom.
  GMAIL_QUOTA_UNITS_PER_SECOND: z.coerce.number().int().min(1).max(1_000_000).default(80),
  // Wall-clock budget for one sync run; large backfills continue on the next run.
  GMAIL_SYNC_RUN_BUDGET_SECONDS: z.coerce.number().int().min(10).max(3600).default(210),
  // Days to keep the plain-text body of a synced email, by its received date.
  // Older bodies are cleared (metadata and the short preview stay). The
  // privacy policy promises this limit, so change both together.
  EMAIL_BODY_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),

  // HubSpot (read-only CRM connection; org-wide, connected by an ADMIN).
  HUBSPOT_CLIENT_ID: optionalNonEmpty,
  HUBSPOT_CLIENT_SECRET: optionalNonEmpty,
  HUBSPOT_REDIRECT_URI: optionalNonEmpty.pipe(z.url().optional()),
  // Client-side pacing: HubSpot allows 110 requests / 10 s per installed app; 90 leaves headroom.
  HUBSPOT_REQUESTS_PER_10S: z.coerce.number().int().min(1).max(1000).default(90),
  HUBSPOT_SYNC_RUN_BUDGET_SECONDS: z.coerce.number().int().min(10).max(3600).default(240),

  // Pipedrive (read-only CRM connection; org-wide, connected by an ADMIN).
  PIPEDRIVE_CLIENT_ID: optionalNonEmpty,
  PIPEDRIVE_CLIENT_SECRET: optionalNonEmpty,
  PIPEDRIVE_REDIRECT_URI: optionalNonEmpty.pipe(z.url().optional()),
  // Client-side pacing. Pipedrive's burst limit depends on the plan; 5/s stays under the lowest one.
  PIPEDRIVE_REQUESTS_PER_SECOND: z.coerce.number().int().min(1).max(100).default(5),

  // Zoho CRM (read-only CRM connection; org-wide, connected by an ADMIN).
  ZOHO_CLIENT_ID: optionalNonEmpty,
  ZOHO_CLIENT_SECRET: optionalNonEmpty,
  ZOHO_REDIRECT_URI: optionalNonEmpty.pipe(z.url().optional()),
  // Accounts server where consent starts. With multi-DC enabled on the client,
  // accounts.zoho.com sends each user on to their own data centre (IN, EU, ...).
  ZOHO_ACCOUNTS_URL: optionalNonEmpty,
  // Client-side pacing. Zoho limits concurrency and daily credits per edition; 5/s is conservative.
  ZOHO_REQUESTS_PER_SECOND: z.coerce.number().int().min(1).max(100).default(5),

  // Wall-clock budget for one Pipedrive / Zoho sync run (HubSpot keeps HUBSPOT_SYNC_RUN_BUDGET_SECONDS).
  CRM_SYNC_RUN_BUDGET_SECONDS: z.coerce.number().int().min(10).max(3600).default(240),

  // Bearer secret for the Spec 03 internal cron endpoints (HubSpot sync, Opportunity Health).
  CRON_SECRET: optionalNonEmpty.pipe(z.string().min(32).optional()),

  // AI follow-up drafts. Draft writing is off until ANTHROPIC_API_KEY is set.
  // The AI wrapper (src/server/ai) is provider-neutral; Anthropic is the only provider for now.
  ANTHROPIC_API_KEY: optionalNonEmpty,
  ANTHROPIC_MODEL: optionalNonEmpty,

  // Test-only endpoint overrides (ignored unless NODE_ENV=test).
  ANTHROPIC_TEST_BASE_URL: optionalNonEmpty,
  GOOGLE_ISSUER: optionalNonEmpty,
  GMAIL_API_BASE_URL: optionalNonEmpty,
  HUBSPOT_API_BASE_URL: optionalNonEmpty,
  HUBSPOT_AUTH_BASE_URL: optionalNonEmpty,
  PIPEDRIVE_OAUTH_BASE_URL: optionalNonEmpty,
  PIPEDRIVE_API_BASE_URL: optionalNonEmpty,
  ZOHO_TEST_BASE_URL: optionalNonEmpty,
});

export type Env = z.infer<typeof envSchema>;

let cached: Env | undefined;

/** Validated server environment. Throws with the offending keys (never values). */
export function getEnv(): Env {
  if (cached) return cached;
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration — ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Test hook: forget cached env after mutating process.env. */
export function resetEnvCache(): void {
  cached = undefined;
}
