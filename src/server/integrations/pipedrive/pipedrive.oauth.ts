import "server-only";

import { randomBytes } from "node:crypto";

import { CrmAuthorizationRevokedError } from "@/domain/crm/types";
import type { DecryptedCredentials } from "@/domain/integrations/adapter";
import { getEnv } from "@/lib/env";
import { ServiceUnavailableError, UpstreamServiceError, ValidationError } from "@/lib/errors";

import { pipedriveMeSchema, pipedriveTokenSchema } from "./pipedrive.types";

/**
 * Pipedrive OAuth 2.0 (authorization code).
 *
 *   GET  https://oauth.pipedrive.com/oauth/authorize   consent (scopes are set on the app, not in the URL)
 *   POST https://oauth.pipedrive.com/oauth/token       authorization_code | refresh_token
 *                                                      (HTTP Basic client auth, form body)
 *
 * The token response names the company's own API host (`api_domain`, e.g.
 * https://acme.pipedrive.com). It is accepted ONLY if it is an https
 * *.pipedrive.com host, so a token is never sent anywhere else.
 *
 * Secrets (client secret, code, tokens) travel in headers or form bodies,
 * never in a URL, and are never logged or put in an error message.
 *
 * READ-ONLY: the granted scopes must all be `*:read` (or `base`); an app that
 * was registered with any `:full`, `admin` or other write scope is refused.
 */
export const PIPEDRIVE_OAUTH_BASE_URL = "https://oauth.pipedrive.com";
export const PIPEDRIVE_REQUIRED_SCOPES = ["deals:read", "contacts:read", "activities:read", "users:read"] as const;
const EXPIRY_SKEW_MS = 5 * 60_000;
const API_DOMAIN = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.pipedrive\.com$/;

export interface PipedriveCredentials {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Validated company API host, e.g. https://acme.pipedrive.com. */
  apiDomain: string;
  companyId: string;
}

export interface PipedriveSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  oauthBaseUrl: string;
}

export function getPipedriveSettings(): PipedriveSettings {
  const env = getEnv();
  if (!env.PIPEDRIVE_CLIENT_ID || !env.PIPEDRIVE_CLIENT_SECRET || !env.PIPEDRIVE_REDIRECT_URI) {
    throw new ServiceUnavailableError("Pipedrive is not configured (PIPEDRIVE_CLIENT_ID / PIPEDRIVE_CLIENT_SECRET / PIPEDRIVE_REDIRECT_URI)");
  }
  const test = env.NODE_ENV === "test";
  return {
    clientId: env.PIPEDRIVE_CLIENT_ID,
    clientSecret: env.PIPEDRIVE_CLIENT_SECRET,
    redirectUri: env.PIPEDRIVE_REDIRECT_URI,
    oauthBaseUrl: (test && env.PIPEDRIVE_OAUTH_BASE_URL) || PIPEDRIVE_OAUTH_BASE_URL,
  };
}

/** The only API hosts a Pipedrive token is ever sent to. */
export function isAllowedPipedriveApiDomain(apiDomain: string): boolean {
  const env = getEnv();
  if (env.NODE_ENV === "test" && env.PIPEDRIVE_API_BASE_URL && apiDomain === env.PIPEDRIVE_API_BASE_URL) return true;
  return API_DOMAIN.test(apiDomain);
}

export function parsePipedriveScopes(scope: string | undefined): string[] {
  return [...new Set((scope ?? "").split(/[\s,]+/).filter(Boolean))].sort();
}

/** Anything beyond reading (`deals:full`, `admin`, `search:full`, ...). */
export function isPipedriveWriteScope(scope: string): boolean {
  return !(scope === "base" || scope.endsWith(":read"));
}

export function validatePipedriveScopes(scopes: readonly string[]): void {
  if (scopes.some(isPipedriveWriteScope)) {
    throw new ValidationError("The Pipedrive app requests write permissions; Tracklibute connects read-only. Connection refused.");
  }
  const missing = PIPEDRIVE_REQUIRED_SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length) throw new ValidationError(`Pipedrive did not grant required read access (${missing.join(", ")}).`);
}

export function parsePipedriveCredentials(raw: DecryptedCredentials): PipedriveCredentials {
  const { accessToken, refreshToken, expiresAt, apiDomain, companyId } = raw as Partial<PipedriveCredentials>;
  if (
    typeof accessToken !== "string" ||
    typeof refreshToken !== "string" ||
    typeof expiresAt !== "number" ||
    typeof apiDomain !== "string" ||
    typeof companyId !== "string" ||
    !isAllowedPipedriveApiDomain(apiDomain)
  ) {
    throw new CrmAuthorizationRevokedError();
  }
  return { accessToken, refreshToken, expiresAt, apiDomain, companyId };
}

export function pipedriveNeedsRefresh(creds: PipedriveCredentials, now = Date.now()): boolean {
  return creds.expiresAt - EXPIRY_SKEW_MS <= now;
}

export function beginPipedriveAuthorization(): { url: string; state: string } {
  const s = getPipedriveSettings();
  const state = randomBytes(32).toString("base64url");
  const url = new URL(`${s.oauthBaseUrl}/oauth/authorize`);
  url.searchParams.set("client_id", s.clientId);
  url.searchParams.set("redirect_uri", s.redirectUri);
  url.searchParams.set("state", state);
  return { url: url.toString(), state };
}

type TokenCall = { ok: true; data: ReturnType<typeof pipedriveTokenSchema.parse> } | { ok: false; status: number; reason: string | null };

async function tokenPost(fetchImpl: typeof fetch, form: Record<string, string>): Promise<TokenCall> {
  const s = getPipedriveSettings();
  let res: Response;
  try {
    res = await fetchImpl(`${s.oauthBaseUrl}/oauth/token`, {
      method: "POST",
      redirect: "error",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${s.clientId}:${s.clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams(form).toString(),
    });
  } catch {
    throw new UpstreamServiceError("Could not reach Pipedrive; try again later");
  }
  if (!res.ok) {
    let reason: string | null = null;
    try {
      const e = (await res.json()) as { error?: unknown };
      if (typeof e.error === "string" && /^[a-z_]{1,64}$/.test(e.error)) reason = e.error;
    } catch {
      // ignore
    }
    return { ok: false, status: res.status, reason };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new UpstreamServiceError("Pipedrive returned an unreadable OAuth response");
  }
  const parsed = pipedriveTokenSchema.safeParse(body);
  if (!parsed.success) throw new UpstreamServiceError("Pipedrive returned an unexpected OAuth response");
  return { ok: true, data: parsed.data };
}

/** The app's credentials themselves were rejected: reconnecting cannot help; an operator must fix config. */
const CLIENT_ERRORS = new Set(["invalid_client", "unauthorized_client"]);

/** GET {api_domain}/api/v1/users/me → the company id the token belongs to. */
export async function fetchPipedriveCompanyId(apiDomain: string, accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  if (!isAllowedPipedriveApiDomain(apiDomain)) throw new UpstreamServiceError("Pipedrive returned an unexpected API domain");
  let res: Response;
  try {
    res = await fetchImpl(`${apiDomain}/api/v1/users/me`, {
      redirect: "error",
      headers: { accept: "application/json", authorization: `Bearer ${accessToken}` },
    });
  } catch {
    throw new UpstreamServiceError("Could not reach Pipedrive; try again later");
  }
  if (res.status === 401 || res.status === 403) throw new ValidationError("Pipedrive did not grant required read access (users:read).");
  if (!res.ok) throw new UpstreamServiceError(`Pipedrive user lookup failed (HTTP ${res.status})`);
  const parsed = pipedriveMeSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new UpstreamServiceError("Pipedrive returned an unexpected user response");
  const companyId = parsed.data.data.company_id;
  if (!companyId || !/^\d{1,20}$/.test(companyId)) throw new UpstreamServiceError("Pipedrive did not return a company id");
  return companyId;
}

export async function exchangePipedriveCode(
  code: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ credentials: PipedriveCredentials; scopes: string[] }> {
  if (!code || code.length > 2048) throw new ValidationError("Missing Pipedrive authorization code");
  const r = await tokenPost(fetchImpl, { grant_type: "authorization_code", code, redirect_uri: getPipedriveSettings().redirectUri });
  if (!r.ok) {
    if (r.reason && CLIENT_ERRORS.has(r.reason)) throw new ServiceUnavailableError("Pipedrive rejected Tracklibute's app credentials");
    throw r.status >= 500
      ? new UpstreamServiceError("Pipedrive is temporarily unavailable; try again")
      : new ValidationError("Pipedrive rejected the authorization. Please try connecting again.");
  }
  const tokens = r.data;
  if (!tokens.refresh_token) throw new UpstreamServiceError("Pipedrive did not return a refresh token");
  const scopes = parsePipedriveScopes(tokens.scope);
  validatePipedriveScopes(scopes);
  const apiDomain = tokens.api_domain.replace(/\/$/, "");
  if (!isAllowedPipedriveApiDomain(apiDomain)) throw new UpstreamServiceError("Pipedrive returned an unexpected API domain");
  const companyId = await fetchPipedriveCompanyId(apiDomain, tokens.access_token, fetchImpl);
  return {
    scopes,
    credentials: {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      apiDomain,
      companyId,
    },
  };
}

/**
 * Refresh (grant_type=refresh_token). 400/401 means the grant is gone (app
 * uninstalled, revoked, or the refresh token expired after 60 idle days) →
 * reconnect, except when Pipedrive rejects the app's own client credentials.
 */
export async function refreshPipedriveCredentials(creds: PipedriveCredentials, fetchImpl: typeof fetch = fetch): Promise<PipedriveCredentials> {
  const r = await tokenPost(fetchImpl, { grant_type: "refresh_token", refresh_token: creds.refreshToken });
  if (!r.ok) {
    if (r.reason && CLIENT_ERRORS.has(r.reason)) throw new ServiceUnavailableError("Pipedrive rejected Tracklibute's app credentials");
    if (r.status === 400 || r.status === 401) {
      throw new CrmAuthorizationRevokedError({ endpoint: "oauth.token", httpStatus: r.status, providerReason: r.reason });
    }
    throw new UpstreamServiceError("Could not refresh Pipedrive access; will retry later");
  }
  const apiDomain = r.data.api_domain.replace(/\/$/, "");
  if (apiDomain !== creds.apiDomain) {
    // A refresh must never silently switch companies or hosts.
    throw new CrmAuthorizationRevokedError({ endpoint: "oauth.token", providerReason: "domain_mismatch" });
  }
  const scopes = parsePipedriveScopes(r.data.scope);
  if (scopes.length && scopes.some(isPipedriveWriteScope)) {
    throw new CrmAuthorizationRevokedError({ endpoint: "oauth.token", providerReason: "write_scope" });
  }
  return {
    accessToken: r.data.access_token,
    refreshToken: r.data.refresh_token ?? creds.refreshToken,
    expiresAt: Date.now() + r.data.expires_in * 1000,
    apiDomain: creds.apiDomain,
    companyId: creds.companyId,
  };
}
