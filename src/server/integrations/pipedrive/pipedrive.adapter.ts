import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import {
  CrmAuthorizationRevokedError,
  type CrmCompanyRecord,
  type CrmContactRecord,
  type CrmDealRecord,
  type CrmPage,
  type CrmSource,
  type CrmStageRecord,
} from "@/domain/crm/types";
import type {
  AuthorizationStart,
  ConnectionHealth,
  ConnectionResult,
  DecryptedCredentials,
  IntegrationAdapter,
} from "@/domain/integrations/adapter";
import { getEnv } from "@/lib/env";
import { ValidationError } from "@/lib/errors";
import {
  type AllowedCrmRequest,
  chunks,
  CrmHttpClient,
  type CrmSession,
  parseCrm,
  readCodeFields,
  translateCrm,
} from "@/server/crm/crm-http";
import { markCrmReauthRequired } from "@/server/crm/crm-reauth";
import { loadIntegrationCredentials, storeIntegrationCredentials } from "@/server/integrations/integrations.service";

import { type Clock, QuotaPacer, realClock } from "../pacing";
import {
  activityTime,
  DEAL_INCLUDE_FIELDS,
  mapPipedriveDeal,
  mapPipedriveOrganization,
  mapPipedrivePerson,
  mapPipedriveStages,
  mapPipedriveUser,
} from "./pipedrive.mapper";
import {
  beginPipedriveAuthorization,
  exchangePipedriveCode,
  fetchPipedriveCompanyId,
  parsePipedriveCredentials,
  type PipedriveCredentials,
  pipedriveNeedsRefresh,
  PIPEDRIVE_REQUIRED_SCOPES,
  refreshPipedriveCredentials,
} from "./pipedrive.oauth";
import {
  type PipedriveDeal,
  pipedriveActivitiesSchema,
  pipedriveDealsSchema,
  pipedriveOrganizationsSchema,
  pipedrivePersonsSchema,
  pipedrivePipelinesSchema,
  pipedriveStagesSchema,
  pipedriveUsersSchema,
} from "./pipedrive.types";

export type PipedriveEndpoint =
  | "users.list"
  | "pipelines.list"
  | "stages.list"
  | "deals.list"
  | "persons.list"
  | "organizations.list"
  | "activities.list";

/** The complete set of Pipedrive API requests Tracklibute can make (all GET). */
export const PIPEDRIVE_ALLOWED_REQUESTS: readonly AllowedCrmRequest<PipedriveEndpoint>[] = [
  { endpoint: "users.list", method: "GET", path: /^\/api\/v1\/users$/ },
  { endpoint: "pipelines.list", method: "GET", path: /^\/api\/v2\/pipelines$/ },
  { endpoint: "stages.list", method: "GET", path: /^\/api\/v2\/stages$/ },
  { endpoint: "deals.list", method: "GET", path: /^\/api\/v2\/deals$/ },
  { endpoint: "persons.list", method: "GET", path: /^\/api\/v2\/persons$/ },
  { endpoint: "organizations.list", method: "GET", path: /^\/api\/v2\/organizations$/ },
  { endpoint: "activities.list", method: "GET", path: /^\/api\/v2\/activities$/ },
];

export const DEALS_PAGE_SIZE = 500;
const META_PAGE_SIZE = 500;
/** `ids` filters accept at most 100 ids. */
export const IDS_BATCH = 100;

/** RFC 3339 without fractional seconds, as Pipedrive's `updated_since` requires. */
export const pipedriveSince = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** CrmSource over the Pipedrive API (v2; users via v1). Read-only by construction. */
export class PipedriveCrmSource implements CrmSource {
  constructor(private readonly client: CrmHttpClient<PipedriveEndpoint>) {}

  get requestCount(): number {
    return this.client.requestCount;
  }

  private async getJson<T>(
    endpoint: PipedriveEndpoint,
    path: string,
    schema: Parameters<typeof parseCrm<T>>[1],
    query: Record<string, string | undefined> = {},
  ): Promise<T> {
    const res = await this.client.get<unknown>(endpoint, path, query);
    return parseCrm("Pipedrive", schema, res.body ?? { data: [] }, endpoint);
  }

  listOwners(): Promise<CrmPage<ReturnType<typeof mapPipedriveUser>>> {
    // /v1/users returns every user of the company in one response.
    return translateCrm(async () => {
      const res = await this.getJson("users.list", "/api/v1/users", pipedriveUsersSchema);
      return { items: res.data.map(mapPipedriveUser), next: null };
    });
  }

  listDealStages(): Promise<readonly CrmStageRecord[]> {
    return translateCrm(async () => {
      const pipelines = await this.all("pipelines.list", "/api/v2/pipelines", pipedrivePipelinesSchema);
      const stages = await this.all("stages.list", "/api/v2/stages", pipedriveStagesSchema);
      return mapPipedriveStages(pipelines, stages);
    });
  }

  private async all<T extends { data: unknown[]; additional_data?: { next_cursor?: string | null } | null }>(
    endpoint: PipedriveEndpoint,
    path: string,
    schema: Parameters<typeof parseCrm<T>>[1],
  ): Promise<T["data"]> {
    const out: unknown[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 100; i++) {
      const res = await this.getJson(endpoint, path, schema, { limit: String(META_PAGE_SIZE), cursor });
      out.push(...res.data);
      cursor = res.additional_data?.next_cursor ?? undefined;
      if (!cursor) break;
    }
    return out as T["data"];
  }

  listDeals(after?: string): Promise<CrmPage<CrmDealRecord>> {
    return translateCrm(() =>
      this.dealPage({ limit: String(DEALS_PAGE_SIZE), cursor: after, sort_by: "id", sort_direction: "asc" }),
    );
  }

  searchDealsModifiedSince(since: number, after?: string) {
    return translateCrm(async () => ({
      ...(await this.dealPage({
        limit: String(DEALS_PAGE_SIZE),
        cursor: after,
        updated_since: pipedriveSince(since),
        sort_by: "update_time",
        sort_direction: "asc",
      })),
      // Cursor pagination has no result window to exhaust.
      capped: false,
    }));
  }

  private async dealPage(query: Record<string, string | undefined>): Promise<CrmPage<CrmDealRecord>> {
    const res = await this.getJson("deals.list", "/api/v2/deals", pipedriveDealsSchema, {
      ...query,
      include_fields: DEAL_INCLUDE_FIELDS.join(","),
    });
    const deals = res.data.filter((d) => !d.is_deleted);
    const lastActivity = await this.lastActivityTimes(deals);
    return { items: deals.map((d) => mapPipedriveDeal(d, lastActivity)), next: res.additional_data?.next_cursor ?? null };
  }

  /** The deal's last activity (Pipedrive gives only its id). */
  private async lastActivityTimes(deals: readonly PipedriveDeal[]): Promise<Map<string, Date>> {
    const ids = [...new Set(deals.flatMap((d) => (d.last_activity_id ? [d.last_activity_id] : [])))];
    const out = new Map<string, Date>();
    for (const chunk of chunks(ids, IDS_BATCH)) {
      const res = await this.getJson("activities.list", "/api/v2/activities", pipedriveActivitiesSchema, {
        ids: chunk.join(","),
        limit: String(IDS_BATCH),
      });
      for (const a of res.data) {
        const t = activityTime(a);
        if (t) out.set(a.id, t);
      }
    }
    return out;
  }

  /** Deals embed their person and organization ids; nothing to look up. */
  async dealAssociations(dealIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
    return new Map(dealIds.map((id) => [id, [] as string[]]));
  }

  getContacts(ids: readonly string[]): Promise<readonly CrmContactRecord[]> {
    return translateCrm(async () => {
      const out: CrmContactRecord[] = [];
      for (const chunk of chunks([...new Set(ids)], IDS_BATCH)) {
        const res = await this.getJson("persons.list", "/api/v2/persons", pipedrivePersonsSchema, { ids: chunk.join(","), limit: String(IDS_BATCH) });
        out.push(...res.data.filter((p) => !p.is_deleted).map(mapPipedrivePerson));
      }
      return out;
    });
  }

  getCompanies(ids: readonly string[]): Promise<readonly CrmCompanyRecord[]> {
    return translateCrm(async () => {
      const out: CrmCompanyRecord[] = [];
      for (const chunk of chunks([...new Set(ids)], IDS_BATCH)) {
        const res = await this.getJson("organizations.list", "/api/v2/organizations", pipedriveOrganizationsSchema, {
          ids: chunk.join(","),
          limit: String(IDS_BATCH),
        });
        out.push(...res.data.filter((o) => !o.is_deleted).map(mapPipedriveOrganization));
      }
      return out;
    });
  }
}

/**
 * Access tokens for the org-wide Pipedrive integration: loads from the vault,
 * refreshes near expiry (about 60-minute tokens), persists refreshed
 * credentials encrypted, and flags REAUTH_REQUIRED when Pipedrive rejects the
 * refresh token.
 */
export class PipedriveTokenProvider {
  private creds: PipedriveCredentials | undefined;

  constructor(
    private readonly auth: AuthContext,
    private readonly integrationId: string,
    private readonly actor: "USER" | "SYSTEM" = "USER",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getSession(forceRefresh: boolean): Promise<CrmSession> {
    try {
      this.creds ??= parsePipedriveCredentials(await loadIntegrationCredentials(this.auth, this.integrationId));
    } catch (err) {
      if (err instanceof CrmAuthorizationRevokedError) await markCrmReauthRequired(this.auth, "PIPEDRIVE", this.integrationId, { actor: this.actor });
      throw err;
    }
    if (!forceRefresh && !pipedriveNeedsRefresh(this.creds)) return { accessToken: this.creds.accessToken, apiBaseUrl: this.creds.apiDomain };
    let next: PipedriveCredentials;
    try {
      next = await refreshPipedriveCredentials(this.creds, this.fetchImpl);
    } catch (err) {
      if (err instanceof CrmAuthorizationRevokedError) {
        await markCrmReauthRequired(this.auth, "PIPEDRIVE", this.integrationId, { actor: this.actor });
      }
      throw err;
    }
    await storeIntegrationCredentials(this.auth, this.integrationId, { ...next }, { tokenExpiresAt: new Date(next.expiresAt), audit: false });
    this.creds = next;
    return { accessToken: next.accessToken, apiBaseUrl: next.apiDomain };
  }
}

/** Pipedrive's error bodies are free text; keep only a coarse, safe reason. */
async function readPipedriveReason(res: Response): Promise<string | null> {
  const code = await readCodeFields(res.clone(), ["error_code", "code"]);
  if (code) return code;
  try {
    const e = (await res.json()) as { error?: unknown; error_info?: unknown };
    const text = `${typeof e.error === "string" ? e.error : ""} ${typeof e.error_info === "string" ? e.error_info : ""}`;
    if (/scope/i.test(text)) return "scope_mismatch";
    if (/daily|token budget/i.test(text)) return "daily_budget";
    return null;
  } catch {
    return null;
  }
}

export interface PipedriveSourceOptions {
  actor?: "USER" | "SYSTEM";
  fetchImpl?: typeof fetch;
  clock?: Clock;
  requestsPerSecond?: number;
}

/** One source = one sync run (its pacer is shared by every call in the run). */
export function createPipedriveCrmSource(auth: AuthContext, integrationId: string, opts: PipedriveSourceOptions = {}): PipedriveCrmSource {
  const clock = opts.clock ?? realClock;
  const tokens = new PipedriveTokenProvider(auth, integrationId, opts.actor, opts.fetchImpl);
  const client = new CrmHttpClient<PipedriveEndpoint>({
    provider: "Pipedrive",
    logPrefix: "pipedrive",
    allowList: PIPEDRIVE_ALLOWED_REQUESTS,
    getSession: (force) => tokens.getSession(force),
    authorization: (t) => `Bearer ${t}`,
    readReason: readPipedriveReason,
    classify: (status, reason) =>
      status === 403 && reason === "scope_mismatch"
        ? "insufficient_scope"
        : status === 429 && reason === "daily_budget"
          ? "daily_limit"
          : null,
    fetchImpl: opts.fetchImpl,
    clock,
    pacer: new QuotaPacer(opts.requestsPerSecond ?? getEnv().PIPEDRIVE_REQUESTS_PER_SECOND, clock),
  });
  return new PipedriveCrmSource(client);
}

/** IntegrationAdapter for Pipedrive: CRM READ only. */
export class PipedriveIntegrationAdapter implements IntegrationAdapter {
  readonly provider = "PIPEDRIVE" as const;
  readonly capabilities = ["crm.read"] as const;
  readonly requiredScopes = PIPEDRIVE_REQUIRED_SCOPES;

  constructor(private readonly opts: { fetchImpl?: typeof fetch } = {}) {}

  async beginAuthorization(): Promise<AuthorizationStart> {
    const { url, state } = beginPipedriveAuthorization();
    // No PKCE / nonce; the transaction cookie still binds state to user + org.
    return { redirectUrl: url, state, nonce: "", codeVerifier: "" };
  }

  async completeAuthorization(input: { requestUrl: string; state: string }): Promise<ConnectionResult> {
    const params = new URL(input.requestUrl).searchParams;
    if (params.get("state") !== input.state) throw new ValidationError("Pipedrive authorization state mismatch");
    const { credentials, scopes } = await exchangePipedriveCode(params.get("code") ?? "", this.opts.fetchImpl);
    return {
      externalAccountId: credentials.companyId,
      scopes,
      credentials: { ...credentials },
      tokenExpiresAt: new Date(credentials.expiresAt),
    };
  }

  async checkConnection(raw: DecryptedCredentials): Promise<ConnectionHealth> {
    try {
      const c = parsePipedriveCredentials(raw);
      await fetchPipedriveCompanyId(c.apiDomain, c.accessToken, this.opts.fetchImpl);
      return { ok: true };
    } catch {
      return { ok: false, detail: "error" };
    }
  }
}
