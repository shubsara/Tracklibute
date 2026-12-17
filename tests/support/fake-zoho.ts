import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * In-process fake of the Zoho endpoints Tracklibute uses:
 *   accounts: /oauth/v2/auth (consent, simulated by `authorize`) · /oauth/v2/token
 *   CRM v8:  org · users · settings/layouts · settings/pipeline · settings/fields ·
 *            Deals (page / page_token, If-Modified-Since → 304) · Contacts / Accounts by ids ·
 *            COQL (POST, read-only select)
 * One server plays both the accounts server and the API domain (ZOHO_TEST_BASE_URL).
 * Every request is recorded so tests can prove nothing else, in particular
 * no write, is ever sent. Unknown requests get 404 and land in `unexpected`.
 */
export const FAKE_ZOHO_CLIENT_ID = "1000.FAKEZOHOCLIENTID";
export const FAKE_ZOHO_CLIENT_SECRET = "fake-zoho-client-secret";

export interface FakeZohoDeal {
  id: string;
  Deal_Name: string;
  Amount: number | null;
  Stage: string;
  Pipeline: { id: string; name: string } | null;
  Owner: { id: string; name: string } | null;
  Closing_Date: string | null;
  Created_Time: string;
  Modified_Time: string;
  Last_Activity_Time: string | null;
  Contact_Name: { id: string; name: string } | null;
  Account_Name: { id: string; name: string } | null;
}

interface Failure {
  path: RegExp;
  status: number;
  body?: unknown;
  times: number;
}

const zohoTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "+00:00");

export class FakeZoho {
  base = "";
  private server!: Server;
  private codes = new Map<string, { scope: string | null }>();
  private refreshTokens = new Map<string, { revoked: boolean }>();
  private accessTokens = new Map<string, number>();
  accessTokenTtlSeconds = 3600;
  /** Overrides merged into successful token responses. */
  tokenResponseExtra: Record<string, unknown> = {};
  /** When set, the token endpoint answers HTTP 200 with `{ error }` (Zoho does this). */
  tokenError200: string | null = null;
  oauthBodies: string[] = [];
  urls: string[] = [];
  requests: string[] = [];
  coqlQueries: string[] = [];
  /** Response statuses in order: "304 /crm/v8/Deals". */
  statuses: string[] = [];
  private current = "";
  unexpected: string[] = [];
  failures: Failure[] = [];
  /** "ok": COQL works; "no_in": `What_Id in (...)` is a syntax error; "off": COQL not permitted. */
  coqlMode: "ok" | "no_in" | "off" = "ok";
  /** false emulates an edition without pipelines (settings/pipeline → 204). */
  pipelinesEnabled = true;
  pageSize = 200;

  orgId = "60012345678";
  currency = "INR";
  users: Array<{ id: string; email: string; full_name: string; status: string }> = [];
  stageMaps = [
    { id: "9001", display_value: "Qualification", actual_value: "Qualification", forecast_type: "Open", sequence_number: 1, probability: 10 },
    { id: "9002", display_value: "Negotiation", actual_value: "Negotiation/Review", forecast_type: "Open", sequence_number: 2, probability: 70 },
    { id: "9003", display_value: "Closed Won", actual_value: "Closed Won", forecast_type: "Closed Won", sequence_number: 3, probability: 100 },
    { id: "9004", display_value: "Closed Lost", actual_value: "Closed Lost", forecast_type: "Closed Lost", sequence_number: 4, probability: 0 },
  ];
  pipeline = { id: "8001", display_value: "Standard", actual_value: "Standard" };
  deals = new Map<string, FakeZohoDeal>();
  contacts = new Map<string, { id: string; Email: string; First_Name: string; Last_Name: string; Modified_Time: string }>();
  accounts = new Map<string, { id: string; Account_Name: string; Website: string | null; Modified_Time: string }>();
  tasks: Array<{ What_Id: string; Due_Date: string; Status: string }> = [];
  events: Array<{ What_Id: string; Start_DateTime: string }> = [];
  private seq = 4_000_000_000_001;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      this.handle(req, res).catch(() => {
        res.statusCode = 500;
        res.end();
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  reset(): void {
    this.deals.clear();
    this.contacts.clear();
    this.accounts.clear();
    this.tasks = [];
    this.events = [];
    this.users = [];
    this.failures = [];
    this.coqlQueries = [];
    this.coqlMode = "ok";
    this.pipelinesEnabled = true;
    this.tokenResponseExtra = {};
    this.tokenError200 = null;
    this.pageSize = 200;
  }

  // ─── Arrangement helpers ───────────────────────────────────────────────────

  fail(path: RegExp, status: number, times = 1, body?: unknown): void {
    this.failures.push({ path, status, times, body });
  }

  private nextId(): string {
    return String(this.seq++);
  }

  /** Simulate the admin approving the app: the callback URL Zoho would redirect to. */
  authorize(authorizationUrl: string, opts: { scope?: string | null; accountsServer?: string; location?: string } = {}): string {
    const u = new URL(authorizationUrl);
    const code = `1000.${randomBytes(12).toString("hex")}`;
    this.codes.set(code, { scope: opts.scope === undefined ? null : opts.scope });
    const cb = new URL(u.searchParams.get("redirect_uri")!);
    cb.searchParams.set("code", code);
    cb.searchParams.set("state", u.searchParams.get("state") ?? "");
    cb.searchParams.set("location", opts.location ?? "in");
    cb.searchParams.set("accounts-server", opts.accountsServer ?? this.base);
    return cb.toString();
  }

  issueTokens(opts: { expiresInSeconds?: number } = {}) {
    const access = `1000.zat${randomBytes(12).toString("hex")}`;
    const refresh = `1000.zrt${randomBytes(12).toString("hex")}`;
    const ttl = opts.expiresInSeconds ?? this.accessTokenTtlSeconds;
    this.accessTokens.set(access, Date.now() + ttl * 1000);
    this.refreshTokens.set(refresh, { revoked: false });
    return { accessToken: access, refreshToken: refresh, expiresAt: Date.now() + ttl * 1000, accountsServer: this.base, apiDomain: this.base, orgId: this.orgId };
  }

  revokeAll(): void {
    for (const r of this.refreshTokens.values()) r.revoked = true;
    this.accessTokens.clear();
  }

  addUser(full_name: string, email: string, status = "active") {
    const u = { id: this.nextId(), email, full_name, status };
    this.users.push(u);
    return u;
  }

  addContact(email: string, first = "Pat", last = "Buyer") {
    const c = { id: this.nextId(), Email: email, First_Name: first, Last_Name: last, Modified_Time: zohoTime(Date.now()) };
    this.contacts.set(c.id, c);
    return c;
  }

  addAccount(name: string, website: string | null) {
    const a = { id: this.nextId(), Account_Name: name, Website: website, Modified_Time: zohoTime(Date.now()) };
    this.accounts.set(a.id, a);
    return a;
  }

  addDeal(d: Partial<FakeZohoDeal> & { Deal_Name: string }, modifiedAt = Date.now()): FakeZohoDeal {
    const deal: FakeZohoDeal = {
      id: this.nextId(),
      Amount: null,
      Stage: "Qualification",
      Pipeline: this.pipelinesEnabled ? { id: this.pipeline.id, name: this.pipeline.display_value } : null,
      Owner: null,
      Closing_Date: null,
      Created_Time: zohoTime(modifiedAt - 86_400_000),
      Modified_Time: zohoTime(modifiedAt),
      Last_Activity_Time: null,
      Contact_Name: null,
      Account_Name: null,
      ...d,
    };
    this.deals.set(deal.id, deal);
    return deal;
  }

  touchDeal(id: string, patch: Partial<FakeZohoDeal>, at = Date.now()): void {
    Object.assign(this.deals.get(id)!, patch, { Modified_Time: zohoTime(at) });
  }

  /** Every request other than a GET, the token call and the read-only COQL POST. Must stay empty. */
  writeRequests(): string[] {
    return this.requests.filter((r) => !r.startsWith("GET ") && r !== "POST /oauth/v2/token" && r !== "POST /crm/v8/coql");
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────

  private send(res: ServerResponse, status: number, body?: unknown): void {
    this.statuses.push(`${status} ${this.current}`);
    res.statusCode = status;
    if (body === undefined) return void res.end();
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  private pick<T extends Record<string, unknown>>(row: T, fields: string | null): Record<string, unknown> {
    if (!fields) return row;
    const keep = new Set(["id", ...fields.split(",")]);
    return Object.fromEntries(Object.entries(row).filter(([k]) => keep.has(k)));
  }

  private coql(query: string): { status: number; body?: unknown } {
    this.coqlQueries.push(query);
    if (!/^\s*select\s/i.test(query)) return { status: 400, body: { code: "SYNTAX_ERROR", status: "error" } };
    if (this.coqlMode === "off") return { status: 403, body: { code: "NO_PERMISSION", status: "error", message: "permission denied" } };
    const inMatch = /What_Id in \(([^)]*)\)/.exec(query);
    if (inMatch && this.coqlMode === "no_in") return { status: 400, body: { code: "SYNTAX_ERROR", status: "error" } };
    const eqMatch = /What_Id = (\d+)/.exec(query);
    const ids = new Set(inMatch ? inMatch[1]!.split(",").map((s) => s.trim()) : eqMatch ? [eqMatch[1]!] : []);
    const limit = Number(/limit (\d+)/.exec(query)?.[1] ?? 200);
    const offset = Number(/offset (\d+)/.exec(query)?.[1] ?? 0);
    let rows: Array<Record<string, unknown>>;
    if (/from Tasks/.test(query)) {
      rows = this.tasks.filter((t) => ids.has(t.What_Id) && t.Status !== "Completed").map((t) => ({ What_Id: { id: t.What_Id }, Due_Date: t.Due_Date, id: this.nextId() }));
    } else if (/from Events/.test(query)) {
      const from = /Start_DateTime >= '([^']+)'/.exec(query)?.[1];
      rows = this.events
        .filter((e) => ids.has(e.What_Id) && (!from || Date.parse(e.Start_DateTime) >= Date.parse(from)))
        .map((e) => ({ What_Id: { id: e.What_Id }, Start_DateTime: e.Start_DateTime, id: this.nextId() }));
    } else {
      return { status: 400, body: { code: "INVALID_QUERY", status: "error" } };
    }
    const slice = rows.slice(offset, offset + limit);
    if (!slice.length) return { status: 204 };
    return { status: 200, body: { data: slice, info: { count: slice.length, more_records: offset + limit < rows.length } } };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.base);
    const method = req.method ?? "GET";
    this.urls.push(url.pathname + url.search);
    this.requests.push(`${method} ${url.pathname}`);
    this.current = url.pathname;
    const raw = method === "POST" ? await this.readBody(req) : "";

    const failure = this.failures.find((f) => f.times > 0 && f.path.test(url.pathname));
    if (failure) {
      failure.times--;
      return this.send(res, failure.status, failure.body ?? { code: "INTERNAL_ERROR", status: "error" });
    }

    if (method === "POST" && url.pathname === "/oauth/v2/token") {
      this.oauthBodies.push(raw);
      const form = new URLSearchParams(raw);
      if (form.get("client_id") !== FAKE_ZOHO_CLIENT_ID || form.get("client_secret") !== FAKE_ZOHO_CLIENT_SECRET) {
        return this.send(res, 200, { error: "invalid_client" });
      }
      if (this.tokenError200) return this.send(res, 200, { error: this.tokenError200 });
      const ttl = this.accessTokenTtlSeconds;
      const access = `1000.zat${randomBytes(12).toString("hex")}`;
      if (form.get("grant_type") === "authorization_code") {
        const grant = this.codes.get(form.get("code") ?? "");
        this.codes.delete(form.get("code") ?? "");
        if (!grant) return this.send(res, 200, { error: "invalid_code" });
        const refresh = `1000.zrt${randomBytes(12).toString("hex")}`;
        this.accessTokens.set(access, Date.now() + ttl * 1000);
        this.refreshTokens.set(refresh, { revoked: false });
        return this.send(res, 200, {
          access_token: access,
          refresh_token: refresh,
          api_domain: this.base,
          token_type: "Bearer",
          expires_in: ttl,
          ...(grant.scope ? { scope: grant.scope } : {}),
          ...this.tokenResponseExtra,
        });
      }
      if (form.get("grant_type") === "refresh_token") {
        const r = this.refreshTokens.get(form.get("refresh_token") ?? "");
        if (!r || r.revoked) return this.send(res, 400, { error: "invalid_code" });
        this.accessTokens.set(access, Date.now() + ttl * 1000);
        return this.send(res, 200, { access_token: access, api_domain: this.base, token_type: "Bearer", expires_in: ttl, ...this.tokenResponseExtra });
      }
      return this.send(res, 200, { error: "unsupported_grant_type" });
    }

    const token = (req.headers.authorization ?? "").replace(/^Zoho-oauthtoken\s+/, "");
    const exp = this.accessTokens.get(token);
    if (!exp || exp <= Date.now()) return this.send(res, 401, { code: "INVALID_TOKEN", status: "error", message: "invalid oauth token" });

    if (method === "POST" && url.pathname === "/crm/v8/coql") {
      let q = "";
      try {
        q = String((JSON.parse(raw) as { select_query?: unknown }).select_query ?? "");
      } catch {
        // fallthrough with empty query
      }
      const r = this.coql(q);
      return this.send(res, r.status, r.body);
    }
    if (method !== "GET") {
      this.unexpected.push(`${method} ${url.pathname}`);
      return this.send(res, 404, { code: "INVALID_URL_PATTERN", status: "error" });
    }

    const q = url.searchParams;
    switch (url.pathname) {
      case "/crm/v8/org":
        return this.send(res, 200, { org: [{ id: this.orgId, company_name: "Acme India", iso_code: this.currency, currency: "Indian Rupee" }] });
      case "/crm/v8/users": {
        const page = Number(q.get("page") ?? "1");
        const per = Number(q.get("per_page") ?? "200");
        const slice = this.users.slice((page - 1) * per, page * per);
        return this.send(res, 200, { users: slice, info: { page, per_page: per, more_records: page * per < this.users.length } });
      }
      case "/crm/v8/settings/layouts":
        return this.send(res, 200, { layouts: [{ id: "7001", name: "Standard", status: "active" }] });
      case "/crm/v8/settings/pipeline":
        if (!this.pipelinesEnabled) return this.send(res, 204);
        if (q.get("layout_id") !== "7001") return this.send(res, 400, { code: "INVALID_DATA", status: "error" });
        return this.send(res, 200, { pipeline: [{ ...this.pipeline, maps: this.stageMaps }] });
      case "/crm/v8/settings/fields":
        return this.send(res, 200, {
          fields: [
            ...["Deal_Name", "Amount", "Closing_Date", "Created_Time", "Modified_Time", "Last_Activity_Time", "Owner", "Contact_Name", "Account_Name"].map((api_name) => ({ api_name })),
            ...(this.pipelinesEnabled ? [{ api_name: "Pipeline" }] : []),
            { api_name: "Stage", pick_list_values: this.stageMaps.map(({ id: _id, ...m }) => m) },
          ],
        });
      case "/crm/v8/Deals": {
        if (!q.get("fields")) return this.send(res, 400, { code: "REQUIRED_PARAM_MISSING", status: "error" });
        let rows = [...this.deals.values()];
        const ims = req.headers["if-modified-since"];
        if (typeof ims === "string") {
          rows = rows.filter((d) => Date.parse(d.Modified_Time) >= Date.parse(ims));
          if (!rows.length) return this.send(res, 304);
        }
        rows.sort((a, b) => (q.get("sort_by") === "Modified_Time" ? Date.parse(a.Modified_Time) - Date.parse(b.Modified_Time) || a.id.localeCompare(b.id) : a.id.localeCompare(b.id)));
        const per = Math.min(Number(q.get("per_page") ?? "200"), this.pageSize);
        const token = q.get("page_token");
        const page = token ? Number(token.replace("tok", "")) : Number(q.get("page") ?? "1");
        if (!token && page * per > 2000) return this.send(res, 400, { code: "LIMIT_REACHED", status: "error" });
        const slice = rows.slice((page - 1) * per, page * per);
        if (!slice.length) return this.send(res, 204);
        const more = page * per < rows.length;
        return this.send(res, 200, {
          data: slice.map((d) => this.pick(d as unknown as Record<string, unknown>, q.get("fields"))),
          info: { page, per_page: per, more_records: more, next_page_token: more && (page + 1) * per > 2000 ? `tok${page + 1}` : null },
        });
      }
      case "/crm/v8/Contacts":
      case "/crm/v8/Accounts": {
        const map = url.pathname.endsWith("Contacts") ? this.contacts : this.accounts;
        const ids = (q.get("ids") ?? "").split(",").filter(Boolean);
        if (ids.length > 100) return this.send(res, 400, { code: "LIMIT_EXCEEDED", status: "error" });
        const rows = ids.flatMap((id) => (map.has(id) ? [this.pick(map.get(id)! as unknown as Record<string, unknown>, q.get("fields"))] : []));
        if (!rows.length) return this.send(res, 204);
        return this.send(res, 200, { data: rows });
      }
      default:
        this.unexpected.push(`${method} ${url.pathname}`);
        return this.send(res, 404, { code: "INVALID_URL_PATTERN", status: "error" });
    }
  }
}
