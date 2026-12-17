import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * In-process fake of the Pipedrive endpoints Tracklibute uses:
 *   OAuth token (code + refresh, HTTP Basic client auth) · v1 users/me · v1 users ·
 *   v2 pipelines · stages · deals (cursor, updated_since) · persons / organizations /
 *   activities by `ids`
 * The same server plays both oauth.pipedrive.com and the company API host
 * (`api_domain`). Every request is recorded so tests can prove nothing else,
 * in particular no write, is ever sent. Unknown requests get 404 and are
 * recorded in `unexpected`.
 */
export const FAKE_PIPEDRIVE_CLIENT_ID = "fake-pipedrive-client-id";
export const FAKE_PIPEDRIVE_CLIENT_SECRET = "fake-pipedrive-client-secret";
export const PIPEDRIVE_READ_SCOPES = ["base", "deals:read", "contacts:read", "activities:read", "users:read"];

export interface FakePipedriveDeal {
  id: number;
  title: string;
  owner_id: number | null;
  person_id: number | null;
  org_id: number | null;
  pipeline_id: number;
  stage_id: number;
  value: number | null;
  currency: string;
  status: "open" | "won" | "lost";
  add_time: string;
  update_time: string;
  won_time?: string | null;
  lost_time?: string | null;
  close_time?: string | null;
  expected_close_date?: string | null;
  next_activity_date?: string | null;
  last_activity_id?: number | null;
  last_incoming_mail_time?: string | null;
  last_outgoing_mail_time?: string | null;
}

interface Failure {
  path: RegExp;
  status: number;
  body?: unknown;
  times: number;
}

const rfc3339 = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

export class FakePipedrive {
  base = "";
  private server!: Server;
  private codes = new Map<string, { companyId: string; scopes: string[] }>();
  private refreshTokens = new Map<string, { companyId: string; scopes: string[]; revoked: boolean }>();
  private accessTokens = new Map<string, { companyId: string; expiresAt: number }>();
  accessTokenTtlSeconds = 3600;
  /** Overrides merged into successful token responses (e.g. a foreign api_domain). */
  tokenResponseExtra: Record<string, unknown> = {};
  oauthBodies: string[] = [];
  urls: string[] = [];
  requests: string[] = [];
  unexpected: string[] = [];
  failures: Failure[] = [];
  pageSize = 500;

  users: Array<{ id: number; name: string; email: string; active_flag: boolean }> = [];
  pipelines = [{ id: 1, name: "Sales" }];
  stages = [
    { id: 11, name: "Qualified", pipeline_id: 1, order_nr: 1, deal_probability: 20 },
    { id: 12, name: "Proposal", pipeline_id: 1, order_nr: 2, deal_probability: 60 },
  ];
  deals = new Map<number, FakePipedriveDeal>();
  persons = new Map<number, { id: number; name: string; emails: Array<{ value: string; primary: boolean }>; update_time: string }>();
  organizations = new Map<number, { id: number; name: string; website: string | null; update_time: string }>();
  activities = new Map<number, { id: number; deal_id: number | null; done: boolean; due_date: string | null; due_time: string | null; marked_as_done_time: string | null }>();
  private seq = 100;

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
    this.persons.clear();
    this.organizations.clear();
    this.activities.clear();
    this.users = [];
    this.failures = [];
    this.tokenResponseExtra = {};
    this.pageSize = 500;
  }

  // ─── Arrangement helpers ───────────────────────────────────────────────────

  fail(path: RegExp, status: number, times = 1, body?: unknown): void {
    this.failures.push({ path, status, times, body });
  }

  /** Simulate the admin approving the app: the callback URL Pipedrive would redirect to. */
  authorize(authorizationUrl: string, opts: { companyId?: string; scopes?: string[] } = {}): string {
    const u = new URL(authorizationUrl);
    const code = `pdcode-${randomBytes(12).toString("hex")}`;
    this.codes.set(code, { companyId: opts.companyId ?? "5550001", scopes: opts.scopes ?? PIPEDRIVE_READ_SCOPES });
    const cb = new URL(u.searchParams.get("redirect_uri")!);
    cb.searchParams.set("code", code);
    cb.searchParams.set("state", u.searchParams.get("state") ?? "");
    return cb.toString();
  }

  issueTokens(companyId: string, opts: { expiresInSeconds?: number } = {}) {
    const access = `pdat-${randomBytes(12).toString("hex")}`;
    const refresh = `pdrt-${randomBytes(12).toString("hex")}`;
    const ttl = opts.expiresInSeconds ?? this.accessTokenTtlSeconds;
    this.accessTokens.set(access, { companyId, expiresAt: Date.now() + ttl * 1000 });
    this.refreshTokens.set(refresh, { companyId, scopes: PIPEDRIVE_READ_SCOPES, revoked: false });
    return { accessToken: access, refreshToken: refresh, expiresAt: Date.now() + ttl * 1000, apiDomain: this.base, companyId };
  }

  revokeAll(): void {
    for (const r of this.refreshTokens.values()) r.revoked = true;
    this.accessTokens.clear();
  }

  addUser(name: string, email: string, active = true) {
    const u = { id: this.seq++, name, email, active_flag: active };
    this.users.push(u);
    return u;
  }

  addPerson(email: string, name = "Pat Buyer") {
    const p = { id: this.seq++, name, emails: [{ value: email, primary: true }], update_time: rfc3339(Date.now()) };
    this.persons.set(p.id, p);
    return p;
  }

  addOrganization(name: string, website: string | null) {
    const o = { id: this.seq++, name, website, update_time: rfc3339(Date.now()) };
    this.organizations.set(o.id, o);
    return o;
  }

  addActivity(a: { deal_id: number | null; done?: boolean; due_date?: string | null; due_time?: string | null; marked_as_done_time?: string | null }) {
    const row = { id: this.seq++, done: false, due_date: null, due_time: null, marked_as_done_time: null, ...a };
    this.activities.set(row.id, row);
    return row;
  }

  addDeal(d: Partial<FakePipedriveDeal> & { title: string }, updatedAt = Date.now()): FakePipedriveDeal {
    const deal: FakePipedriveDeal = {
      id: this.seq++,
      owner_id: null,
      person_id: null,
      org_id: null,
      pipeline_id: 1,
      stage_id: 11,
      value: null,
      currency: "INR",
      status: "open",
      add_time: rfc3339(updatedAt - 86_400_000),
      update_time: rfc3339(updatedAt),
      ...d,
    };
    this.deals.set(deal.id, deal);
    return deal;
  }

  touchDeal(id: number, patch: Partial<FakePipedriveDeal>, at = Date.now()): void {
    const d = this.deals.get(id)!;
    Object.assign(d, patch, { update_time: rfc3339(at) });
  }

  /** Every non-GET request (OAuth token calls aside). Must stay empty: the plug-in is read-only. */
  writeRequests(): string[] {
    return this.requests.filter((r) => !r.startsWith("GET ") && !r.startsWith("POST /oauth/token"));
  }

  // ─── HTTP ──────────────────────────────────────────────────────────────────

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.statusCode = status;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }

  private page<T extends { id: number }>(rows: T[], url: URL) {
    const limit = Math.min(Number(url.searchParams.get("limit") ?? this.pageSize), this.pageSize);
    const start = Number(url.searchParams.get("cursor") ?? "0");
    const slice = rows.slice(start, start + limit);
    const next = start + limit < rows.length ? String(start + limit) : null;
    return { success: true, data: slice, additional_data: { next_cursor: next } };
  }

  private byIds<T extends { id: number }>(map: Map<number, T>, url: URL) {
    const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean).map(Number);
    if (ids.length > 100) return null;
    return { success: true, data: ids.flatMap((id) => (map.has(id) ? [map.get(id)!] : [])), additional_data: { next_cursor: null } };
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.base);
    const method = req.method ?? "GET";
    this.urls.push(url.pathname + url.search);
    this.requests.push(`${method} ${url.pathname}`);
    const raw = method === "POST" ? await this.readBody(req) : "";

    const failure = this.failures.find((f) => f.times > 0 && f.path.test(url.pathname));
    if (failure) {
      failure.times--;
      return this.send(res, failure.status, failure.body ?? { success: false, error: "injected" });
    }

    if (method === "POST" && url.pathname === "/oauth/token") {
      this.oauthBodies.push(raw);
      const basic = Buffer.from(`${FAKE_PIPEDRIVE_CLIENT_ID}:${FAKE_PIPEDRIVE_CLIENT_SECRET}`).toString("base64");
      if (req.headers.authorization !== `Basic ${basic}`) return this.send(res, 401, { error: "invalid_client" });
      const form = new URLSearchParams(raw);
      let grant: { companyId: string; scopes: string[] } | undefined;
      let refresh: string | undefined;
      if (form.get("grant_type") === "authorization_code") {
        grant = this.codes.get(form.get("code") ?? "");
        this.codes.delete(form.get("code") ?? "");
      } else if (form.get("grant_type") === "refresh_token") {
        const r = this.refreshTokens.get(form.get("refresh_token") ?? "");
        if (r && !r.revoked) {
          grant = r;
          refresh = form.get("refresh_token")!;
        }
      }
      if (!grant) return this.send(res, 400, { error: "invalid_grant" });
      const access = `pdat-${randomBytes(12).toString("hex")}`;
      refresh ??= `pdrt-${randomBytes(12).toString("hex")}`;
      this.accessTokens.set(access, { companyId: grant.companyId, expiresAt: Date.now() + this.accessTokenTtlSeconds * 1000 });
      this.refreshTokens.set(refresh, { companyId: grant.companyId, scopes: grant.scopes, revoked: false });
      return this.send(res, 200, {
        access_token: access,
        token_type: "Bearer",
        refresh_token: refresh,
        scope: grant.scopes.join(","),
        expires_in: this.accessTokenTtlSeconds,
        api_domain: this.base,
        ...this.tokenResponseExtra,
      });
    }

    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    const who = this.accessTokens.get(token);
    if (!who || who.expiresAt <= Date.now()) return this.send(res, 401, { success: false, error: "unauthorized access", errorCode: 401 });
    if (method !== "GET") {
      this.unexpected.push(`${method} ${url.pathname}`);
      return this.send(res, 404, { success: false, error: "not found" });
    }

    switch (url.pathname) {
      case "/api/v1/users/me":
        return this.send(res, 200, { success: true, data: { id: 1, company_id: Number(who.companyId), company_domain: "acme" } });
      case "/api/v1/users":
        return this.send(res, 200, { success: true, data: this.users });
      case "/api/v2/pipelines":
        return this.send(res, 200, this.page(this.pipelines.map((p) => ({ ...p, is_deleted: false })), url));
      case "/api/v2/stages":
        return this.send(res, 200, this.page(this.stages.map((s) => ({ ...s, is_deleted: false })), url));
      case "/api/v2/deals": {
        let rows = [...this.deals.values()];
        const since = url.searchParams.get("updated_since");
        if (since) {
          if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(since)) return this.send(res, 400, { success: false, error: "bad updated_since" });
          rows = rows.filter((d) => Date.parse(d.update_time) >= Date.parse(since));
        }
        rows.sort((a, b) => (url.searchParams.get("sort_by") === "update_time" ? Date.parse(a.update_time) - Date.parse(b.update_time) || a.id - b.id : a.id - b.id));
        const include = new Set((url.searchParams.get("include_fields") ?? "").split(","));
        const optional = ["next_activity_date", "last_activity_id", "last_incoming_mail_time", "last_outgoing_mail_time"] as const;
        const shaped = rows.map((d) => {
          const out: Record<string, unknown> = { ...d, is_deleted: false };
          for (const f of optional) if (!include.has(f)) delete out[f];
          return out as unknown as FakePipedriveDeal;
        });
        return this.send(res, 200, this.page(shaped, url));
      }
      case "/api/v2/persons":
      case "/api/v2/organizations":
      case "/api/v2/activities": {
        const map = url.pathname.endsWith("persons") ? this.persons : url.pathname.endsWith("organizations") ? this.organizations : this.activities;
        const body = this.byIds(map as Map<number, { id: number }>, url);
        if (!body) return this.send(res, 400, { success: false, error: "too many ids" });
        return this.send(res, 200, body);
      }
      default:
        this.unexpected.push(`${method} ${url.pathname}`);
        return this.send(res, 404, { success: false, error: "not found" });
    }
  }
}
