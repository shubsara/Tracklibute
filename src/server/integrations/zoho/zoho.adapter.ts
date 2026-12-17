import "server-only";

import type { AuthContext } from "@/domain/auth/auth-context";
import {
  CrmAuthorizationRevokedError,
  type CrmCompanyRecord,
  type CrmContactRecord,
  type CrmDealRecord,
  type CrmOwnerRecord,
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
import { log } from "@/lib/log";
import {
  type AllowedCrmRequest,
  chunks,
  crmDate,
  crmEndOfDay,
  CrmHttpClient,
  CrmHttpError,
  type CrmHttpErrorKind,
  type CrmSession,
  parseCrm,
  translateCrm,
} from "@/server/crm/crm-http";
import { markCrmReauthRequired } from "@/server/crm/crm-reauth";
import { loadIntegrationCredentials, storeIntegrationCredentials } from "@/server/integrations/integrations.service";

import { type Clock, QuotaPacer, realClock } from "../pacing";
import {
  ACCOUNT_FIELDS,
  buildZohoStageIndex,
  CONTACT_FIELDS,
  CORE_DEAL_FIELDS,
  DEAL_FIELDS,
  emptyStageIndex,
  mapZohoAccount,
  mapZohoContact,
  mapZohoDeal,
  mapZohoUser,
  type ZohoStageIndex,
  zohoIfModifiedSince,
} from "./zoho.mapper";
import {
  beginZohoAuthorization,
  exchangeZohoCode,
  fetchZohoOrgId,
  parseZohoCredentials,
  refreshZohoCredentials,
  type ZohoCredentials,
  zohoNeedsRefresh,
  ZOHO_REQUIRED_SCOPES,
} from "./zoho.oauth";
import {
  type ZohoDeal,
  type ZohoPipeline,
  zohoAccountsSchema,
  zohoActivityRowsSchema,
  zohoContactsSchema,
  zohoDealsSchema,
  zohoFieldsSchema,
  zohoLayoutsSchema,
  zohoOrgSchema,
  zohoPipelinesSchema,
  zohoUsersSchema,
} from "./zoho.types";

export type ZohoEndpoint =
  | "org.get"
  | "users.list"
  | "layouts.list"
  | "pipelines.get"
  | "fields.list"
  | "deals.list"
  | "contacts.list"
  | "accounts.list"
  | "coql.query";

/**
 * The complete set of Zoho CRM API requests Tracklibute can make. All are GET
 * except COQL, which is a read-only SELECT query sent with POST.
 */
export const ZOHO_ALLOWED_REQUESTS: readonly AllowedCrmRequest<ZohoEndpoint>[] = [
  { endpoint: "org.get", method: "GET", path: /^\/crm\/v8\/org$/ },
  { endpoint: "users.list", method: "GET", path: /^\/crm\/v8\/users$/ },
  { endpoint: "layouts.list", method: "GET", path: /^\/crm\/v8\/settings\/layouts$/ },
  { endpoint: "pipelines.get", method: "GET", path: /^\/crm\/v8\/settings\/pipeline$/ },
  { endpoint: "fields.list", method: "GET", path: /^\/crm\/v8\/settings\/fields$/ },
  { endpoint: "deals.list", method: "GET", path: /^\/crm\/v8\/Deals$/ },
  { endpoint: "contacts.list", method: "GET", path: /^\/crm\/v8\/Contacts$/ },
  { endpoint: "accounts.list", method: "GET", path: /^\/crm\/v8\/Accounts$/ },
  { endpoint: "coql.query", method: "POST", path: /^\/crm\/v8\/coql$/ },
];

export const DEALS_PAGE_SIZE = 200;
export const IDS_BATCH = 100;
const COQL_LIMIT = 200;
/** COQL can page up to 2,000 rows per query (LIMIT offset ≤ 1,800). */
const COQL_MAX_OFFSET = 1_800;

/** Deal list cursor: "p:<page>" while page numbers work, "t:<token>" after 2,000 records. */
function parseCursor(after: string | undefined): { page?: string; page_token?: string } {
  if (!after) return { page: "1" };
  if (after.startsWith("t:")) return { page_token: after.slice(2) };
  const n = Number(after.replace(/^p:/, ""));
  return { page: String(Number.isInteger(n) && n > 0 ? n : 1) };
}

/** Only bare numeric ids go into a COQL query (never text). */
const coqlId = (id: string) => (/^\d{1,30}$/.test(id) ? id : null);

type NextActivityMode = "in" | "each" | "off";

/** CrmSource over the Zoho CRM v8 API. Read-only by construction. */
export class ZohoCrmSource implements CrmSource {
  private stageIndex: Promise<ZohoStageIndex> | undefined;
  private dealFieldList: Promise<readonly string[]> | undefined;
  private orgCurrency: Promise<string | null> | undefined;
  private nextActivityMode: NextActivityMode = "in";

  constructor(
    private readonly client: CrmHttpClient<ZohoEndpoint>,
    private readonly now: () => number = Date.now,
  ) {}

  get requestCount(): number {
    return this.client.requestCount;
  }

  private async getJson<T>(
    endpoint: ZohoEndpoint,
    path: string,
    schema: Parameters<typeof parseCrm<T>>[1],
    query: Record<string, string | undefined> = {},
    headers: Record<string, string> = {},
  ): Promise<T> {
    const res = await this.client.get<unknown>(endpoint, path, query, headers);
    // 204 No Content / 304 Not Modified: an empty list.
    return parseCrm("Zoho CRM", schema, res.body ?? {}, endpoint);
  }

  listOwners(after?: string): Promise<CrmPage<CrmOwnerRecord>> {
    return translateCrm(async () => {
      const page = Number(after ?? "1") || 1;
      const res = await this.getJson("users.list", "/crm/v8/users", zohoUsersSchema, {
        type: "AllUsers",
        per_page: "200",
        page: String(page),
      });
      return { items: res.users.map(mapZohoUser), next: res.info?.more_records ? String(page + 1) : null };
    });
  }

  listDealStages(): Promise<readonly CrmStageRecord[]> {
    return translateCrm(async () => {
      const index = this.loadStageIndex();
      this.stageIndex = index;
      return (await index).stages;
    });
  }

  /** Pipelines of every active Deals layout; the Stage picklist when the edition has none. */
  private async loadStageIndex(): Promise<ZohoStageIndex> {
    const pipelines: ZohoPipeline[] = [];
    try {
      const layouts = await this.getJson("layouts.list", "/crm/v8/settings/layouts", zohoLayoutsSchema, { module: "Deals" });
      for (const l of layouts.layouts) {
        if (l.status && l.status.toLowerCase() !== "active") continue;
        const res = await this.getJson("pipelines.get", "/crm/v8/settings/pipeline", zohoPipelinesSchema, { layout_id: l.id });
        pipelines.push(...res.pipeline);
      }
    } catch (err) {
      if (!isFeatureMissing(err)) throw err;
      log.info("zoho.pipelines_not_available", { reason: err instanceof CrmHttpError ? err.kind : "unknown" });
    }
    if (pipelines.length) return buildZohoStageIndex(pipelines, null);
    const fields = await this.getJson("fields.list", "/crm/v8/settings/fields", zohoFieldsSchema, { module: "Deals" });
    const stage = fields.fields.find((f) => f.api_name === "Stage");
    return buildZohoStageIndex([], stage?.pick_list_values ?? []);
  }

  /** Stage metadata for mapping deals; if it cannot be read, deals keep an unknown status. */
  private async index(): Promise<ZohoStageIndex> {
    this.stageIndex ??= this.loadStageIndex();
    try {
      return await this.stageIndex;
    } catch (err) {
      log.warn("zoho.stage_index_unavailable", { reason: err instanceof CrmHttpError ? err.kind : "unknown" });
      this.stageIndex = Promise.resolve(emptyStageIndex());
      return this.stageIndex;
    }
  }

  /** Only request deal fields that exist in this org (Pipeline, Currency vary by edition). */
  private fields(): Promise<readonly string[]> {
    this.dealFieldList ??= (async () => {
      try {
        const res = await this.getJson("fields.list", "/crm/v8/settings/fields", zohoFieldsSchema, { module: "Deals" });
        const have = new Set(res.fields.map((f) => f.api_name));
        const list = DEAL_FIELDS.filter((f) => have.has(f));
        return list.length ? list : [...CORE_DEAL_FIELDS];
      } catch (err) {
        if (err instanceof CrmHttpError && ["rate_limited", "daily_limit", "transient", "unauthorized"].includes(err.kind)) throw err;
        return [...CORE_DEAL_FIELDS];
      }
    })();
    return this.dealFieldList;
  }

  private currency(): Promise<string | null> {
    this.orgCurrency ??= (async () => {
      try {
        const res = await this.getJson("org.get", "/crm/v8/org", zohoOrgSchema);
        const iso = res.org[0]?.iso_code ?? null;
        return iso && /^[A-Z]{3}$/.test(iso) ? iso : null;
      } catch {
        return null;
      }
    })();
    return this.orgCurrency;
  }

  listDeals(after?: string): Promise<CrmPage<CrmDealRecord>> {
    return translateCrm(() => this.dealPage(after, { sort_by: "id", sort_order: "asc" }, {}));
  }

  searchDealsModifiedSince(since: number, after?: string) {
    return translateCrm(async () => ({
      ...(await this.dealPage(after, { sort_by: "Modified_Time", sort_order: "asc" }, { "If-Modified-Since": zohoIfModifiedSince(since) })),
      // page_token pagination has no result window to exhaust.
      capped: false,
    }));
  }

  private async dealPage(
    after: string | undefined,
    sort: Record<string, string>,
    headers: Record<string, string>,
  ): Promise<CrmPage<CrmDealRecord>> {
    const cursor = parseCursor(after);
    const res = await this.getJson(
      "deals.list",
      "/crm/v8/Deals",
      zohoDealsSchema,
      { fields: (await this.fields()).join(","), per_page: String(DEALS_PAGE_SIZE), ...cursor, ...sort },
      headers,
    );
    const [index, currency] = await Promise.all([this.index(), this.currency()]);
    const open = res.data.filter((d) => {
      const probe = mapZohoDeal(d, index, null, new Map());
      return probe.isClosed !== true;
    });
    const next = await this.nextActivities(open);
    let nextCursor: string | null = null;
    if (res.info?.more_records) {
      if (res.info.next_page_token) nextCursor = `t:${res.info.next_page_token}`;
      else if (cursor.page) nextCursor = `p:${Number(cursor.page) + 1}`;
    }
    return { items: res.data.map((d) => mapZohoDeal(d, index, currency, next)), next: nextCursor };
  }

  /**
   * Earliest open task due date / upcoming event start per open deal, via
   * read-only COQL. Falls back to one query per deal if this org rejects
   * `What_Id in (…)`; if COQL is unavailable, next activity stays unknown.
   */
  private async nextActivities(deals: readonly ZohoDeal[]): Promise<Map<string, Date>> {
    const out = new Map<string, Date>();
    const ids = deals.map((d) => coqlId(d.id)).filter((v): v is string => v !== null);
    if (!ids.length || this.nextActivityMode === "off") return out;
    const keep = (dealId: string | null | undefined, at: Date | null) => {
      if (!dealId || !at) return;
      const prev = out.get(dealId);
      if (!prev || at < prev) out.set(dealId, at);
    };
    const nowIso = new Date(this.now()).toISOString().replace(/\.\d{3}Z$/, "+00:00");
    const run = async (criteria: string) => {
      for (let offset = 0; offset <= COQL_MAX_OFFSET; offset += COQL_LIMIT) {
        const tasks = await this.coql(
          `select What_Id, Due_Date from Tasks where (${criteria}) and Status != 'Completed' limit ${COQL_LIMIT} offset ${offset}`,
        );
        for (const r of tasks.data) keep(r.What_Id?.id, crmEndOfDay(r.Due_Date ?? null));
        if (!tasks.info?.more_records) break;
      }
      for (let offset = 0; offset <= COQL_MAX_OFFSET; offset += COQL_LIMIT) {
        const events = await this.coql(
          `select What_Id, Start_DateTime from Events where (${criteria}) and Start_DateTime >= '${nowIso}' limit ${COQL_LIMIT} offset ${offset}`,
        );
        for (const r of events.data) keep(r.What_Id?.id, crmDate(r.Start_DateTime ?? null));
        if (!events.info?.more_records) break;
      }
    };
    try {
      if (this.nextActivityMode === "in") {
        try {
          for (const chunk of chunks(ids, IDS_BATCH)) await run(`What_Id in (${chunk.join(",")})`);
          return out;
        } catch (err) {
          if (!(err instanceof CrmHttpError) || err.kind !== "bad_request") throw err;
          log.info("zoho.next_activity_fallback", { reason: err.reason });
          this.nextActivityMode = "each";
          out.clear();
        }
      }
      for (const id of ids) await run(`What_Id = ${id}`);
    } catch (err) {
      if (!isFeatureMissing(err)) throw err;
      this.nextActivityMode = "off";
      out.clear();
      log.warn("zoho.next_activity_unavailable", { reason: err instanceof CrmHttpError ? (err.reason ?? err.kind) : "unknown" });
    }
    return out;
  }

  private async coql(selectQuery: string) {
    const res = await this.client.query<unknown>("coql.query", "/crm/v8/coql", { select_query: selectQuery });
    return parseCrm("Zoho CRM", zohoActivityRowsSchema, res.body ?? {}, "coql.query");
  }

  /** Zoho deals embed their contact and account ids; nothing to look up. */
  async dealAssociations(dealIds: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
    return new Map(dealIds.map((id) => [id, [] as string[]]));
  }

  getContacts(ids: readonly string[]): Promise<readonly CrmContactRecord[]> {
    return translateCrm(async () => {
      const out: CrmContactRecord[] = [];
      for (const chunk of chunks([...new Set(ids)], IDS_BATCH)) {
        const res = await this.getJson("contacts.list", "/crm/v8/Contacts", zohoContactsSchema, {
          ids: chunk.join(","),
          fields: CONTACT_FIELDS.join(","),
        });
        out.push(...res.data.map(mapZohoContact));
      }
      return out;
    });
  }

  getCompanies(ids: readonly string[]): Promise<readonly CrmCompanyRecord[]> {
    return translateCrm(async () => {
      const out: CrmCompanyRecord[] = [];
      for (const chunk of chunks([...new Set(ids)], IDS_BATCH)) {
        const res = await this.getJson("accounts.list", "/crm/v8/Accounts", zohoAccountsSchema, {
          ids: chunk.join(","),
          fields: ACCOUNT_FIELDS.join(","),
        });
        out.push(...res.data.map(mapZohoAccount));
      }
      return out;
    });
  }
}

/** Errors that mean "this edition/org does not offer it", not "stop the sync". */
function isFeatureMissing(err: unknown): boolean {
  return err instanceof CrmHttpError && (err.kind === "bad_request" || err.kind === "not_found" || err.kind === "forbidden");
}

/**
 * Access tokens for the org-wide Zoho integration (1-hour tokens): loads from
 * the vault, refreshes near expiry, persists refreshed credentials encrypted,
 * and flags REAUTH_REQUIRED when Zoho rejects the refresh token.
 */
export class ZohoTokenProvider {
  private creds: ZohoCredentials | undefined;

  constructor(
    private readonly auth: AuthContext,
    private readonly integrationId: string,
    private readonly actor: "USER" | "SYSTEM" = "USER",
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async getSession(forceRefresh: boolean): Promise<CrmSession> {
    try {
      this.creds ??= parseZohoCredentials(await loadIntegrationCredentials(this.auth, this.integrationId));
    } catch (err) {
      if (err instanceof CrmAuthorizationRevokedError) await markCrmReauthRequired(this.auth, "ZOHO_CRM", this.integrationId, { actor: this.actor });
      throw err;
    }
    if (!forceRefresh && !zohoNeedsRefresh(this.creds)) return { accessToken: this.creds.accessToken, apiBaseUrl: this.creds.apiDomain };
    let next: ZohoCredentials;
    try {
      next = await refreshZohoCredentials(this.creds, this.fetchImpl);
    } catch (err) {
      if (err instanceof CrmAuthorizationRevokedError) {
        await markCrmReauthRequired(this.auth, "ZOHO_CRM", this.integrationId, { actor: this.actor });
      }
      throw err;
    }
    await storeIntegrationCredentials(this.auth, this.integrationId, { ...next }, { tokenExpiresAt: new Date(next.expiresAt), audit: false });
    this.creds = next;
    return { accessToken: next.accessToken, apiBaseUrl: next.apiDomain };
  }
}

/** Zoho error bodies: `{code, status:"error"}` or `{data:[{code, status:"error"}]}`. */
function zohoCode(body: unknown): string | null {
  const b = body as { code?: unknown; status?: unknown; data?: unknown } | null;
  const pick = (o: { code?: unknown } | null | undefined) =>
    o && typeof o.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(o.code) ? o.code : null;
  if (!b || typeof b !== "object") return null;
  return pick(b) ?? (Array.isArray(b.data) ? pick(b.data[0] as { code?: unknown }) : null);
}

async function readZohoReason(res: Response): Promise<string | null> {
  try {
    return zohoCode(await res.json());
  } catch {
    return null;
  }
}

export function classifyZoho(status: number, reason: string | null): CrmHttpErrorKind | null {
  if (reason === "OAUTH_SCOPE_MISMATCH") return "insufficient_scope";
  if (reason === "TOO_MANY_REQUESTS") return "rate_limited";
  if (reason && /LIMIT_(REACHED|EXCEEDED)/.test(reason) && status !== 400) return "daily_limit";
  if (reason === "NO_PERMISSION" || reason === "PERMISSION_DENIED") return "forbidden";
  if (reason === "INVALID_TOKEN" || reason === "AUTHENTICATION_FAILURE") return "unauthorized";
  return null;
}

export interface ZohoSourceOptions {
  actor?: "USER" | "SYSTEM";
  fetchImpl?: typeof fetch;
  clock?: Clock;
  requestsPerSecond?: number;
}

/** One source = one sync run (its pacer is shared by every call in the run). */
export function createZohoCrmSource(auth: AuthContext, integrationId: string, opts: ZohoSourceOptions = {}): ZohoCrmSource {
  const clock = opts.clock ?? realClock;
  const tokens = new ZohoTokenProvider(auth, integrationId, opts.actor, opts.fetchImpl);
  const client = new CrmHttpClient<ZohoEndpoint>({
    provider: "Zoho CRM",
    logPrefix: "zoho_crm",
    allowList: ZOHO_ALLOWED_REQUESTS,
    getSession: (force) => tokens.getSession(force),
    authorization: (t) => `Zoho-oauthtoken ${t}`,
    readReason: readZohoReason,
    classify: classifyZoho,
    inspectOkBody: (body) => {
      const b = body as { status?: unknown } | null;
      const code = zohoCode(body);
      return b && b.status === "error" && code ? { kind: classifyZoho(400, code) ?? "bad_request", reason: code } : null;
    },
    refreshOn401: (reason) => reason !== "OAUTH_SCOPE_MISMATCH",
    fetchImpl: opts.fetchImpl,
    clock,
    pacer: new QuotaPacer(opts.requestsPerSecond ?? getEnv().ZOHO_REQUESTS_PER_SECOND, clock),
  });
  return new ZohoCrmSource(client, () => clock.now());
}

/** IntegrationAdapter for Zoho CRM: CRM READ only. */
export class ZohoIntegrationAdapter implements IntegrationAdapter {
  readonly provider = "ZOHO_CRM" as const;
  readonly capabilities = ["crm.read"] as const;
  readonly requiredScopes = ZOHO_REQUIRED_SCOPES;

  constructor(private readonly opts: { fetchImpl?: typeof fetch } = {}) {}

  async beginAuthorization(): Promise<AuthorizationStart> {
    const { url, state } = beginZohoAuthorization();
    return { redirectUrl: url, state, nonce: "", codeVerifier: "" };
  }

  async completeAuthorization(input: { requestUrl: string; state: string }): Promise<ConnectionResult> {
    const params = new URL(input.requestUrl).searchParams;
    if (params.get("state") !== input.state) throw new ValidationError("Zoho authorization state mismatch");
    const { credentials, scopes } = await exchangeZohoCode(params.get("code") ?? "", params.get("accounts-server"), this.opts.fetchImpl);
    return {
      externalAccountId: credentials.orgId,
      scopes,
      credentials: { ...credentials },
      tokenExpiresAt: new Date(credentials.expiresAt),
    };
  }

  async checkConnection(raw: DecryptedCredentials): Promise<ConnectionHealth> {
    try {
      const c = parseZohoCredentials(raw);
      await fetchZohoOrgId(c.apiDomain, c.accessToken, this.opts.fetchImpl);
      return { ok: true };
    } catch {
      return { ok: false, detail: "error" };
    }
  }
}
