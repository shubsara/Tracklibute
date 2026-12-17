import "server-only";

import { randomBytes } from "node:crypto";

import { CrmAuthorizationRevokedError } from "@/domain/crm/types";
import type { DecryptedCredentials } from "@/domain/integrations/adapter";
import { getEnv } from "@/lib/env";
import { ServiceUnavailableError, UpstreamServiceError, ValidationError } from "@/lib/errors";

import { zohoOrgSchema, zohoTokenSchema } from "./zoho.types";

/**
 * Zoho CRM OAuth 2.0 (server-based client, multi data-centre).
 *
 *   GET  https://accounts.zoho.com/oauth/v2/auth     consent (access_type=offline, prompt=consent)
 *   →    callback ?code=…&state=…&location=in&accounts-server=https://accounts.zoho.in
 *   POST {accounts-server}/oauth/v2/token            authorization_code | refresh_token (form body)
 *
 * Each Zoho account lives in ONE data centre. The callback names its accounts
 * server and the token response names its API domain; both are accepted only
 * if they are a known Zoho data centre AND belong to the same one, so tokens
 * are never sent to any other host.
 *
 * Zoho reports token errors with HTTP 200 and `{"error": "..."}`; both are handled.
 *
 * READ-ONLY: every requested and granted scope must end in `.READ`.
 */
export const ZOHO_DEFAULT_ACCOUNTS_URL = "https://accounts.zoho.com";
export const ZOHO_REQUIRED_SCOPES = [
  "ZohoCRM.modules.deals.READ",
  "ZohoCRM.modules.contacts.READ",
  "ZohoCRM.modules.accounts.READ",
  "ZohoCRM.modules.tasks.READ",
  "ZohoCRM.modules.events.READ",
  "ZohoCRM.users.READ",
  "ZohoCRM.org.READ",
  "ZohoCRM.settings.layouts.READ",
  "ZohoCRM.settings.pipeline.READ",
  "ZohoCRM.settings.fields.READ",
  "ZohoCRM.coql.READ",
] as const;
const EXPIRY_SKEW_MS = 5 * 60_000;

/** Zoho data centres: accounts server → API domain. */
export const ZOHO_DATA_CENTRES: Readonly<Record<string, string>> = {
  "https://accounts.zoho.com": "https://www.zohoapis.com",
  "https://accounts.zoho.eu": "https://www.zohoapis.eu",
  "https://accounts.zoho.in": "https://www.zohoapis.in",
  "https://accounts.zoho.com.au": "https://www.zohoapis.com.au",
  "https://accounts.zoho.jp": "https://www.zohoapis.jp",
  "https://accounts.zohocloud.ca": "https://www.zohoapis.ca",
  "https://accounts.zoho.sa": "https://www.zohoapis.sa",
  "https://accounts.zoho.uk": "https://www.zohoapis.uk",
  "https://accounts.zoho.com.cn": "https://www.zohoapis.com.cn",
};

export interface ZohoCredentials {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Validated accounts server of the user's data centre. */
  accountsServer: string;
  /** Validated API domain of the same data centre. */
  apiDomain: string;
  orgId: string;
}

export interface ZohoSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  consentBaseUrl: string;
}

const strip = (u: string) => u.trim().replace(/\/+$/, "");

function testBase(): string | null {
  const env = getEnv();
  return env.NODE_ENV === "test" && env.ZOHO_TEST_BASE_URL ? strip(env.ZOHO_TEST_BASE_URL) : null;
}

export function isAllowedZohoAccountsServer(url: string): boolean {
  const u = strip(url);
  return u === testBase() || Object.hasOwn(ZOHO_DATA_CENTRES, u);
}

/** The API domain must be the one that belongs to the accounts server's data centre. */
export function isAllowedZohoApiDomain(apiDomain: string, accountsServer: string): boolean {
  const a = strip(accountsServer);
  const d = strip(apiDomain);
  const t = testBase();
  if (t && a === t) return d === t;
  return Object.hasOwn(ZOHO_DATA_CENTRES, a) && ZOHO_DATA_CENTRES[a] === d;
}

export function getZohoSettings(): ZohoSettings {
  const env = getEnv();
  if (!env.ZOHO_CLIENT_ID || !env.ZOHO_CLIENT_SECRET || !env.ZOHO_REDIRECT_URI) {
    throw new ServiceUnavailableError("Zoho CRM is not configured (ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET / ZOHO_REDIRECT_URI)");
  }
  const consentBaseUrl = testBase() ?? strip(env.ZOHO_ACCOUNTS_URL ?? ZOHO_DEFAULT_ACCOUNTS_URL);
  if (!isAllowedZohoAccountsServer(consentBaseUrl)) {
    throw new ServiceUnavailableError("ZOHO_ACCOUNTS_URL is not a known Zoho accounts server");
  }
  return { clientId: env.ZOHO_CLIENT_ID, clientSecret: env.ZOHO_CLIENT_SECRET, redirectUri: env.ZOHO_REDIRECT_URI, consentBaseUrl };
}

export function parseZohoScopes(scope: string | undefined): string[] {
  return [...new Set((scope ?? "").split(/[\s,]+/).filter(Boolean))].sort();
}

export const isZohoWriteScope = (scope: string) => !/\.READ$/i.test(scope);

export function validateZohoScopes(scopes: readonly string[]): void {
  if (scopes.some(isZohoWriteScope)) {
    throw new ValidationError("Zoho granted more than read access; Tracklibute connects read-only. Connection refused.");
  }
  const lower = new Set(scopes.map((s) => s.toLowerCase()));
  const missing = ZOHO_REQUIRED_SCOPES.filter((s) => !lower.has(s.toLowerCase()));
  if (missing.length) throw new ValidationError(`Zoho did not grant required read access (${missing.join(", ")}).`);
}

export function parseZohoCredentials(raw: DecryptedCredentials): ZohoCredentials {
  const { accessToken, refreshToken, expiresAt, accountsServer, apiDomain, orgId } = raw as Partial<ZohoCredentials>;
  if (
    typeof accessToken !== "string" ||
    typeof refreshToken !== "string" ||
    typeof expiresAt !== "number" ||
    typeof accountsServer !== "string" ||
    typeof apiDomain !== "string" ||
    typeof orgId !== "string" ||
    !isAllowedZohoAccountsServer(accountsServer) ||
    !isAllowedZohoApiDomain(apiDomain, accountsServer)
  ) {
    throw new CrmAuthorizationRevokedError();
  }
  return { accessToken, refreshToken, expiresAt, accountsServer, apiDomain, orgId };
}

export function zohoNeedsRefresh(creds: ZohoCredentials, now = Date.now()): boolean {
  return creds.expiresAt - EXPIRY_SKEW_MS <= now;
}

export function beginZohoAuthorization(): { url: string; state: string } {
  const s = getZohoSettings();
  const state = randomBytes(32).toString("base64url");
  const url = new URL(`${s.consentBaseUrl}/oauth/v2/auth`);
  url.searchParams.set("scope", ZOHO_REQUIRED_SCOPES.join(","));
  url.searchParams.set("client_id", s.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("redirect_uri", s.redirectUri);
  url.searchParams.set("state", state);
  return { url: url.toString(), state };
}

type TokenCall =
  | { ok: true; data: ReturnType<typeof zohoTokenSchema.parse> & { access_token: string; expires_in: number } }
  | { ok: false; status: number; reason: string | null };

async function tokenPost(fetchImpl: typeof fetch, accountsServer: string, form: Record<string, string>): Promise<TokenCall> {
  const s = getZohoSettings();
  let res: Response;
  try {
    res = await fetchImpl(`${strip(accountsServer)}/oauth/v2/token`, {
      method: "POST",
      redirect: "error",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...form, client_id: s.clientId, client_secret: s.clientSecret }).toString(),
    });
  } catch {
    throw new UpstreamServiceError("Could not reach Zoho; try again later");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    if (res.ok) throw new UpstreamServiceError("Zoho returned an unreadable OAuth response");
  }
  const parsed = zohoTokenSchema.safeParse(body ?? {});
  const err = parsed.success ? parsed.data.error : undefined;
  if (!res.ok || err) {
    const reason = err && /^[a-z_]{1,64}$/i.test(err) ? err : null;
    return { ok: false, status: res.ok ? 400 : res.status, reason };
  }
  if (!parsed.success || !parsed.data.access_token || !parsed.data.expires_in) {
    throw new UpstreamServiceError("Zoho returned an unexpected OAuth response");
  }
  return { ok: true, data: { ...parsed.data, access_token: parsed.data.access_token, expires_in: parsed.data.expires_in } };
}

/** The app's own credentials were rejected: reconnecting cannot help; an operator must fix config. */
const CLIENT_ERRORS = new Set(["invalid_client", "invalid_client_secret", "unauthorized_client", "invalid_redirect_uri"]);

/** GET {apiDomain}/crm/v8/org → the Zoho CRM organization the token belongs to. */
export async function fetchZohoOrgId(apiDomain: string, accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(`${strip(apiDomain)}/crm/v8/org`, {
      redirect: "error",
      headers: { accept: "application/json", authorization: `Zoho-oauthtoken ${accessToken}` },
    });
  } catch {
    throw new UpstreamServiceError("Could not reach Zoho CRM; try again later");
  }
  if (res.status === 401 || res.status === 403) throw new ValidationError("Zoho did not grant required read access (ZohoCRM.org.READ).");
  if (!res.ok) throw new UpstreamServiceError(`Zoho CRM organization lookup failed (HTTP ${res.status})`);
  const parsed = zohoOrgSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new UpstreamServiceError("Zoho CRM returned an unexpected organization response");
  const orgId = parsed.data.org[0]?.id ?? "";
  if (!/^\d{1,30}$/.test(orgId)) throw new UpstreamServiceError("Zoho CRM did not return an organization id");
  return orgId;
}

/**
 * Exchange the code. `accountsServer` comes from the callback's
 * `accounts-server` parameter and must be a known Zoho data centre.
 */
export async function exchangeZohoCode(
  code: string,
  accountsServer: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ credentials: ZohoCredentials; scopes: string[] }> {
  if (!code || code.length > 2048) throw new ValidationError("Missing Zoho authorization code");
  const server = strip(accountsServer || getZohoSettings().consentBaseUrl);
  if (!isAllowedZohoAccountsServer(server)) throw new ValidationError("Zoho sent the sign-in back from an unknown data centre.");
  const r = await tokenPost(fetchImpl, server, { grant_type: "authorization_code", code, redirect_uri: getZohoSettings().redirectUri });
  if (!r.ok) {
    if (r.reason && CLIENT_ERRORS.has(r.reason)) throw new ServiceUnavailableError("Zoho rejected Tracklibute's app credentials");
    throw r.status >= 500
      ? new UpstreamServiceError("Zoho is temporarily unavailable; try again")
      : new ValidationError("Zoho rejected the authorization. Please try connecting again.");
  }
  const t = r.data;
  if (!t.refresh_token) throw new UpstreamServiceError("Zoho did not return a refresh token");
  // Zoho may omit `scope`; then the consent screen showed exactly what we requested (all READ).
  const scopes = t.scope ? parseZohoScopes(t.scope) : [...ZOHO_REQUIRED_SCOPES].sort();
  validateZohoScopes(scopes);
  const apiDomain = strip(t.api_domain ?? "");
  if (!isAllowedZohoApiDomain(apiDomain, server)) throw new UpstreamServiceError("Zoho returned an unexpected API domain");
  const orgId = await fetchZohoOrgId(apiDomain, t.access_token, fetchImpl);
  return {
    scopes,
    credentials: {
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      expiresAt: Date.now() + t.expires_in * 1000,
      accountsServer: server,
      apiDomain,
      orgId,
    },
  };
}

/**
 * Refresh (grant_type=refresh_token). Zoho refresh tokens do not expire but
 * are revoked when the user removes the app (or after 20 newer ones):
 * `invalid_code` / `invalid_token` → reconnect.
 */
export async function refreshZohoCredentials(creds: ZohoCredentials, fetchImpl: typeof fetch = fetch): Promise<ZohoCredentials> {
  const r = await tokenPost(fetchImpl, creds.accountsServer, { grant_type: "refresh_token", refresh_token: creds.refreshToken });
  if (!r.ok) {
    if (r.reason && CLIENT_ERRORS.has(r.reason)) throw new ServiceUnavailableError("Zoho rejected Tracklibute's app credentials");
    if (r.status === 400 || r.status === 401) {
      throw new CrmAuthorizationRevokedError({ endpoint: "oauth.token", httpStatus: r.status, providerReason: r.reason });
    }
    throw new UpstreamServiceError("Could not refresh Zoho access; will retry later");
  }
  if (r.data.api_domain && strip(r.data.api_domain) !== creds.apiDomain) {
    throw new CrmAuthorizationRevokedError({ endpoint: "oauth.token", providerReason: "domain_mismatch" });
  }
  const scopes = parseZohoScopes(r.data.scope);
  if (scopes.some(isZohoWriteScope)) {
    throw new CrmAuthorizationRevokedError({ endpoint: "oauth.token", providerReason: "write_scope" });
  }
  return { ...creds, accessToken: r.data.access_token, expiresAt: Date.now() + r.data.expires_in * 1000 };
}
