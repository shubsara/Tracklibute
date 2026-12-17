import "server-only";

import {
  CrmAuthorizationRevokedError,
  CrmError,
  type CrmErrorDiagnostics,
} from "@/domain/crm/types";
import { log } from "@/lib/log";

import { type Clock, type QuotaPacer, realClock } from "../integrations/pacing";

/**
 * Shared READ-ONLY HTTP client for the Pipedrive and Zoho CRM adapters
 * (HubSpot keeps its own, older client).
 *
 * Every request passes a closed allow-list of (method, path) pairs declared by
 * the provider. Any other method or path throws before a network call is made,
 * so there is no code path that can create, update or delete a CRM record.
 * The only POST a provider may allow is a read-only query endpoint (Zoho COQL).
 *
 * 401 → one forced token refresh, then "unauthorized". 429 → back off
 * (Retry-After, else truncated exponential). 5xx / network → bounded retries.
 * Errors carry endpoint + HTTP status + a machine-readable provider code only,
 * never bodies or headers that could echo tokens or CRM data.
 */
export interface AllowedCrmRequest<E extends string> {
  readonly endpoint: E;
  readonly method: "GET" | "POST";
  readonly path: RegExp;
}

export class CrmRequestNotAllowedError extends Error {
  constructor(provider: string, method: string, path: string) {
    // Never echo the full path (defence in depth against secrets in URLs).
    super(`${provider} request refused by the read-only allow-list (${method} ${path.split("/").slice(0, 4).join("/")}…)`);
    this.name = "CrmRequestNotAllowedError";
  }
}

export function assertAllowedCrmRequest<E extends string>(
  provider: string,
  allowList: readonly AllowedCrmRequest<E>[],
  method: string,
  path: string,
  endpoint?: E,
): E {
  const m = method.toUpperCase();
  const hit = allowList.find((r) => r.method === m && r.path.test(path) && (!endpoint || r.endpoint === endpoint));
  if (!hit) throw new CrmRequestNotAllowedError(provider, m, path);
  return hit.endpoint;
}

export type CrmHttpErrorKind =
  | "unauthorized"
  | "insufficient_scope"
  | "forbidden"
  | "rate_limited"
  | "daily_limit"
  | "transient"
  | "not_found"
  | "bad_request";

export class CrmHttpError extends Error {
  constructor(
    readonly provider: string,
    readonly kind: CrmHttpErrorKind,
    readonly status: number,
    readonly reason: string | null,
    readonly endpoint: string,
  ) {
    super(`${provider} API ${endpoint} ${kind} (HTTP ${status}${reason ? `, ${reason}` : ""})`);
    this.name = "CrmHttpError";
  }
}

/** Transport errors → provider-neutral CRM errors (non-secret diagnostics only). */
export function toCrmError(err: unknown): unknown {
  if (err instanceof CrmError || !(err instanceof CrmHttpError)) return err;
  const d: CrmErrorDiagnostics = { endpoint: err.endpoint, httpStatus: err.status, providerReason: err.reason };
  const p = err.provider;
  switch (err.kind) {
    case "unauthorized":
    case "insufficient_scope":
      return new CrmAuthorizationRevokedError(d);
    case "forbidden":
      return new CrmError(`${p} denied access to this resource`, "forbidden", d);
    case "rate_limited":
      return new CrmError(`${p} rate limit reached; retry later`, "rate_limited", d);
    case "daily_limit":
      return new CrmError(`${p} daily API allowance nearly spent; resuming later`, "daily_limit", d);
    case "transient":
      return new CrmError(`${p} is temporarily unavailable`, "transient", d);
    default:
      return new CrmError(`${p} returned an unexpected response (HTTP ${err.status})`, "invalid_response", d);
  }
}

export async function translateCrm<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw toCrmError(err);
  }
}

export function parseCrm<T>(
  provider: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
  endpoint: string,
): T {
  const r = schema.safeParse(value);
  if (!r.success) throw new CrmError(`${provider} returned an unexpected response shape`, "invalid_response", { endpoint });
  return r.data;
}

export const chunks = <T>(xs: readonly T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** What the token provider hands the client for each request. */
export interface CrmSession {
  readonly accessToken: string;
  /** Per-account API base URL (Pipedrive company domain, Zoho data-centre domain). */
  readonly apiBaseUrl: string;
}

export interface CrmHttpClientOptions<E extends string> {
  /** Display name, used in error messages ("Pipedrive"). */
  provider: string;
  /** Prefix for log events ("pipedrive"). */
  logPrefix: string;
  allowList: readonly AllowedCrmRequest<E>[];
  getSession: (forceRefresh: boolean) => Promise<CrmSession>;
  /** Authorization header value for a token ("Bearer x", "Zoho-oauthtoken x"). */
  authorization: (token: string) => string;
  /** Machine-readable provider code from an error response (never free text). */
  readReason: (res: Response) => Promise<string | null>;
  /** Provider-specific classification of a non-OK status; null = use the defaults. */
  classify?: (status: number, reason: string | null) => CrmHttpErrorKind | null;
  /** Optional check of an OK body (Zoho can report errors with HTTP 200). */
  inspectOkBody?: (body: unknown) => { kind: CrmHttpErrorKind; reason: string | null } | null;
  /** True when a 401 with this reason means "refresh the token and retry". Default: every 401. */
  refreshOn401?: (reason: string | null) => boolean;
  fetchImpl?: typeof fetch;
  clock?: Clock;
  pacer?: QuotaPacer;
  maxRateLimitRetries?: number;
  maxTransientRetries?: number;
}

const RATE_LIMIT_MAX_BACKOFF_MS = 32_000;
const RETRY_AFTER_MAX_MS = 64_000;

export function crmBackoffMs(attempt: number, random = Math.random): number {
  return Math.min(RATE_LIMIT_MAX_BACKOFF_MS, 1000 * 2 ** attempt) + Math.floor(random() * 1000);
}

export interface CrmHttpResponse<T> {
  /** Null for 204 No Content and 304 Not Modified. */
  readonly body: T | null;
  readonly status: number;
}

export class CrmHttpClient<E extends string> {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: Clock;
  private readonly maxRateLimitRetries: number;
  private readonly maxTransientRetries: number;
  /** Requests sent by this client (non-secret counters for logs/tests). */
  requestCount = 0;

  constructor(private readonly opts: CrmHttpClientOptions<E>) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.clock = opts.clock ?? realClock;
    this.maxRateLimitRetries = opts.maxRateLimitRetries ?? 5;
    this.maxTransientRetries = opts.maxTransientRetries ?? 3;
  }

  get<T>(
    endpoint: E,
    path: string,
    query: Record<string, string | undefined> = {},
    headers: Record<string, string> = {},
  ): Promise<CrmHttpResponse<T>> {
    return this.send(endpoint, "GET", path, { query, headers });
  }

  /** POST for read-only query endpoints only — enforced by the allow-list. */
  query<T>(endpoint: E, path: string, body: unknown): Promise<CrmHttpResponse<T>> {
    return this.send(endpoint, "POST", path, { body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  }

  private async send<T>(
    endpoint: E,
    method: "GET" | "POST",
    path: string,
    init: { query?: Record<string, string | undefined>; body?: string; headers?: Record<string, string> },
  ): Promise<CrmHttpResponse<T>> {
    const { provider, logPrefix, allowList } = this.opts;
    assertAllowedCrmRequest(provider, allowList, method, path, endpoint);
    let refreshed = false;
    let rateLimitAttempts = 0;
    let transientAttempts = 0;
    for (;;) {
      await this.opts.pacer?.acquire(1);
      let res: Response;
      try {
        const session = await this.opts.getSession(false);
        const url = new URL(session.apiBaseUrl.replace(/\/$/, "") + path);
        for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
        this.requestCount++;
        res = await this.fetchImpl(url, {
          method,
          headers: { accept: "application/json", ...init.headers, authorization: this.opts.authorization(session.accessToken) },
          body: init.body,
          redirect: "error",
        });
      } catch (err) {
        if (err instanceof CrmHttpError || err instanceof CrmError || transientAttempts >= this.maxTransientRetries || !isNetworkError(err)) {
          throw err;
        }
        await this.clock.sleep(transientBackoff(transientAttempts++));
        continue;
      }

      if (res.status === 204 || res.status === 304) return { body: null, status: res.status };
      if (res.ok) {
        let body: unknown;
        try {
          body = await res.json();
        } catch {
          throw new CrmHttpError(provider, "bad_request", res.status, "unreadable_body", endpoint);
        }
        const problem = this.opts.inspectOkBody?.(body);
        if (problem) throw new CrmHttpError(provider, problem.kind, res.status, problem.reason, endpoint);
        return { body: body as T, status: res.status };
      }

      const reason = await this.opts.readReason(res);
      const custom = this.opts.classify?.(res.status, reason) ?? null;
      if (res.status === 401 && (custom === null || custom === "unauthorized")) {
        if (!refreshed && (this.opts.refreshOn401?.(reason) ?? true)) {
          refreshed = true;
          await this.opts.getSession(true);
          continue;
        }
        throw new CrmHttpError(provider, "unauthorized", 401, reason, endpoint);
      }
      if (custom === "daily_limit") throw new CrmHttpError(provider, "daily_limit", res.status, reason, endpoint);
      if (res.status === 429 || custom === "rate_limited") {
        if (rateLimitAttempts >= this.maxRateLimitRetries) throw new CrmHttpError(provider, "rate_limited", res.status, reason, endpoint);
        const delay = retryAfterMs(res) ?? crmBackoffMs(rateLimitAttempts);
        rateLimitAttempts++;
        log.warn(`${logPrefix}.rate_limited_retry`, { endpoint, httpStatus: res.status, providerReason: reason, attempt: rateLimitAttempts, delayMs: delay });
        this.opts.pacer?.pauseUntil(this.clock.now() + delay);
        await this.clock.sleep(delay);
        continue;
      }
      if (custom) throw new CrmHttpError(provider, custom, res.status, reason, endpoint);
      if (res.status >= 500) {
        if (transientAttempts >= this.maxTransientRetries) throw new CrmHttpError(provider, "transient", res.status, reason, endpoint);
        await this.clock.sleep(retryAfterMs(res) ?? transientBackoff(transientAttempts++));
        continue;
      }
      if (res.status === 401) throw new CrmHttpError(provider, "unauthorized", 401, reason, endpoint);
      if (res.status === 403) throw new CrmHttpError(provider, "forbidden", 403, reason, endpoint);
      if (res.status === 404) throw new CrmHttpError(provider, "not_found", 404, reason, endpoint);
      throw new CrmHttpError(provider, "bad_request", res.status, reason, endpoint);
    }
  }
}

function transientBackoff(attempt: number): number {
  return Math.min(8_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);
}

function retryAfterMs(res: Response): number | null {
  const v = res.headers.get("retry-after");
  if (!v) return null;
  const secs = Number(v);
  return Number.isFinite(secs) ? Math.min(RETRY_AFTER_MAX_MS, Math.max(0, secs * 1000)) : null;
}

const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_SOCKET"]);
function isNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code ?? (err.cause as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
  return err instanceof TypeError && /^fetch failed$/i.test(err.message);
}

/** Read a JSON error body and return the first value that looks like a machine code. */
export async function readCodeFields(res: Response, fields: readonly string[]): Promise<string | null> {
  try {
    const e = (await res.json()) as Record<string, unknown>;
    for (const f of fields) {
      const v = e?.[f];
      if (typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/.test(v)) return v;
    }
    return null;
  } catch {
    return null;
  }
}

// ─── Small mapping helpers shared by the Pipedrive and Zoho mappers ─────────

const MAX_TEXT = 200;

/** Strip control characters, trim, cap length. CRM text is untrusted data. */
export function crmText(v: unknown, max = MAX_TEXT): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const t = String(v).replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return t ? t.slice(0, max) : null;
}

export function crmAmount(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && Math.abs(n) < 1e16 ? n.toFixed(2) : null;
}

/** Numeric / opaque record ids. */
export function crmId(v: unknown): string | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v).trim();
  return /^[A-Za-z0-9_-]{1,64}$/.test(s) ? s : null;
}

export function crmDate(v: unknown): Date | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const t = Date.parse(v.trim());
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  return d.getUTCFullYear() < 1971 || d.getUTCFullYear() > 9999 ? null : d;
}

/**
 * A date-only value (YYYY-MM-DD) as the END of that day in UTC, so a next
 * step due "today" is not reported as overdue before the day is over.
 */
export function crmEndOfDay(v: unknown): Date | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return crmDate(v);
  return crmDate(`${v.trim()}T23:59:59.999Z`);
}

/** A date-only value as the START of that day in UTC (close dates). */
export function crmStartOfDay(v: unknown): Date | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.trim())) return crmDate(v);
  return crmDate(`${v.trim()}T00:00:00.000Z`);
}

export function latest(...dates: (Date | null)[]): Date | null {
  return dates.reduce<Date | null>((m, d) => (d && (!m || d > m) ? d : m), null);
}
