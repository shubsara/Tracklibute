import Link from "next/link";

import { hasRole } from "@/domain/auth/auth-context";
import { formatMoney, greetingFor, KIND_LABEL, isValidTimeZone, parseTodayFilter, type TodayFilter, type TodayItem } from "@/domain/today/today";
import { getPageIdentity, requirePageAuth } from "@/server/auth/page-session";
import { getMe } from "@/server/me/me.service";
import { getToday } from "@/server/today/today.service";

import { Landing } from "./_legal/landing";
import { TONE_BOX, TONE_EDGE, ToneChip } from "./_today/chip";
import { DraftPanel } from "./_today/draft-panel";

export const dynamic = "force-dynamic";

const DEFAULT_TIME_ZONE = "Asia/Kolkata";

type Search = { filter?: string; mine?: string; id?: string; drafts?: string };

function href(params: { filter: TodayFilter; mine: boolean; id?: string }): string {
  const q = new URLSearchParams();
  if (params.filter !== "all") q.set("filter", params.filter);
  if (params.mine) q.set("mine", "true");
  if (params.id) q.set("id", params.id);
  const s = q.toString();
  return s ? `/?${s}` : "/";
}

function Tile({ label, value, note, tone }: { label: string; value: number; note: string; tone?: "risk" | "attention" | "good" }) {
  const valueColor = tone === "risk" ? "text-risk-fg" : tone === "attention" ? "text-attention-fg" : tone === "good" ? "text-good-fg" : "text-ink";
  return (
    <div className="rounded-xl border border-line bg-white p-4">
      <p className="text-xs font-medium tracking-wide text-muted uppercase">{label}</p>
      <p className={`font-display mt-1 text-3xl font-semibold ${valueColor}`}>{value}</p>
      <p className="mt-1 text-xs text-muted">{note}</p>
    </div>
  );
}

function kindLine(item: TodayItem): string {
  const money = formatMoney(item.amount, item.currency);
  return [KIND_LABEL[item.kind], money, item.ownerName].filter(Boolean).join(" · ");
}

function ActionButton({ id, action, label, returnTo, primary, extra }: { id: string; action: "accept" | "snooze"; label: string; returnTo: string; primary?: boolean; extra?: Record<string, string> }) {
  return (
    <form method="post" action={`/api/recommendations/${id}/${action}`}>
      <input type="hidden" name="returnTo" value={returnTo} />
      {Object.entries(extra ?? {}).map(([k, v]) => (
        <input key={k} type="hidden" name={k} value={v} />
      ))}
      <button
        type="submit"
        className={
          primary
            ? "rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-hover"
            : "rounded-lg border border-line bg-white px-4 py-2 text-sm font-medium text-ink hover:bg-page"
        }
      >
        {label}
      </button>
    </form>
  );
}

function Detail({
  item,
  canAct,
  returnTo,
  itemHref,
  draftsOutcome,
  timeZone,
}: {
  item: TodayItem;
  canAct: boolean;
  returnTo: string;
  itemHref: string;
  draftsOutcome: string | null;
  timeZone: string;
}) {
  const when = (iso: string) =>
    new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(iso));
  return (
    <section aria-label="Follow-up detail" className="space-y-5 rounded-xl border border-line bg-white p-5">
      <div className="space-y-1">
        <p className="text-xs text-muted">{[kindLine(item), item.crmName ? `from ${item.crmName}` : null].filter(Boolean).join(" · ")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xl font-semibold">{item.name}</h2>
          <ToneChip tone={item.tone} />
        </div>
        <p className="flex flex-wrap gap-3 text-sm">
          {item.crmHref && (
            <a href={item.crmHref} target="_blank" rel="noopener noreferrer" className="font-medium text-accent hover:text-accent-hover hover:underline">
              Open in {item.crmName ?? "CRM"}
            </a>
          )}
          {item.appHref && (
            <Link href={item.appHref} className="font-medium text-accent hover:text-accent-hover hover:underline">
              See deal health
            </Link>
          )}
        </p>
      </div>

      <div className={`rounded-lg border-l-4 p-3 text-sm ${TONE_BOX[item.tone]}`}>
        <p className="font-semibold">Why it&apos;s here:</p>
        <ul className="mt-1 space-y-0.5">
          {(item.reasons.length ? item.reasons : [item.reason]).map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
        {item.limitedSignal && <p className="mt-2 text-xs opacity-90">The owner&apos;s Gmail isn&apos;t connected, so some emails may be missing.</p>}
      </div>

      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-muted-strong">Last activity</h3>
        {item.timeline.length === 0 ? (
          <p className="text-sm text-muted">No activity recorded yet.</p>
        ) : (
          <ol className="space-y-2 border-l border-line pl-4">
            {item.timeline.map((t) => (
              <li key={`${t.label}-${t.at}`} className="relative text-sm">
                <span aria-hidden className="absolute top-1.5 -left-[1.3rem] h-2 w-2 rounded-full bg-accent" />
                <span className="text-ink">{t.label}</span> <span className="text-muted">· {when(t.at)}</span>
              </li>
            ))}
          </ol>
        )}
      </div>

      {canAct && (
        <div className="border-t border-line pt-4">
          <DraftPanel recommendationId={item.id} returnTo={itemHref} draftSavedAt={item.draftSavedAt} permissionOutcome={draftsOutcome} />
        </div>
      )}

      {canAct ? (
        <div className="flex flex-wrap gap-2 border-t border-line pt-4">
          <ActionButton id={item.id} action="accept" label="I handled it" returnTo={returnTo} primary />
          <ActionButton id={item.id} action="snooze" label="Snooze 2 days" returnTo={returnTo} extra={{ days: "2" }} />
        </div>
      ) : (
        <p className="border-t border-line pt-4 text-xs text-muted">Viewers can see follow-ups but can&apos;t mark them handled.</p>
      )}
    </section>
  );
}

/** Today: the follow-ups that need someone today, riskiest first. Signed-out visitors see the public home page. */
export default async function TodayPage({ searchParams }: { searchParams: Promise<Search> }) {
  if (!(await getPageIdentity())) return <Landing />;
  const auth = await requirePageAuth();
  const sp = await searchParams;
  const filter = parseTodayFilter(sp.filter);
  const mine = sp.mine === "true";
  const timeZone = isValidTimeZone(process.env.APP_TIME_ZONE) ? process.env.APP_TIME_ZONE : DEFAULT_TIME_ZONE;
  const now = new Date();
  const [me, today] = await Promise.all([getMe(auth), getToday(auth, { mine, filter, now, timeZone })]);
  const selected = today.items.find((i) => i.id === sp.id) ?? today.items[0] ?? null;
  const canAct = hasRole(auth, "MEMBER");
  const returnTo = href({ filter, mine });
  const firstName = (me.user.name ?? "").trim().split(/\s+/)[0] || null;
  const dateLine = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long" }).format(now);
  const total = today.counts.all;
  const headline = total === 0 ? "Nothing needs you today." : `${total} follow-up${total === 1 ? "" : "s"} need${total === 1 ? "s" : ""} you today.`;

  const pills: { key: TodayFilter; label: string; count: number }[] = [
    { key: "all", label: "All", count: today.counts.all },
    { key: "leads", label: "New leads", count: today.counts.leads },
    { key: "deals", label: "Deals", count: today.counts.deals },
  ];

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-sm text-muted">{dateLine}</p>
          <h1 className="mt-1 text-2xl font-semibold md:text-3xl">
            {greetingFor(now, timeZone)}
            {firstName ? `, ${firstName}` : ""}. {headline}
          </h1>
        </div>
        <div role="group" aria-label="Whose follow-ups" className="inline-flex rounded-lg border border-line bg-white p-1 text-sm">
          <Link href={href({ filter, mine: true })} aria-current={mine ? "true" : undefined} className={`rounded-md px-3 py-1.5 ${mine ? "bg-accent font-medium text-white" : "text-muted-strong hover:bg-page"}`}>
            Mine
          </Link>
          <Link href={href({ filter, mine: false })} aria-current={!mine ? "true" : undefined} className={`rounded-md px-3 py-1.5 ${!mine ? "bg-accent font-medium text-white" : "text-muted-strong hover:bg-page"}`}>
            Whole team
          </Link>
        </div>
      </header>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Tile label="At risk now" value={today.counts.atRisk} note="Likely to go cold without a reply" tone="risk" />
        <Tile label="Needs attention" value={today.counts.needsAttention} note="Worth a nudge today" tone="attention" />
        <Tile label="Done today" value={today.counts.doneToday} note="Handled or fixed since midnight" tone="good" />
      </div>

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <section aria-label="Follow-up queue" className="rounded-xl border border-line bg-white">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
            <nav aria-label="Filter" className="flex flex-wrap gap-1.5 text-sm">
              {pills.map((p) => (
                <Link
                  key={p.key}
                  href={href({ filter: p.key, mine })}
                  aria-current={filter === p.key ? "true" : undefined}
                  className={`rounded-full px-3 py-1 ${filter === p.key ? "bg-ink font-medium text-white" : "bg-page text-muted-strong hover:bg-line"}`}
                >
                  {p.label} {p.count}
                </Link>
              ))}
            </nav>
            <p className="text-xs text-muted">Sorted by risk, then value</p>
          </div>
          {today.items.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-muted">
              <p className="font-medium text-ink">All clear. Nothing in this list needs you today.</p>
              {mine && <p className="mt-1">Only deals and leads mapped to you are shown. Switch to Whole team to see the rest.</p>}
            </div>
          ) : (
            <ul>
              {today.items.map((item) => {
                const isSelected = selected?.id === item.id;
                return (
                  <li key={item.id} className="border-b border-line last:border-b-0">
                    <Link
                      href={href({ filter, mine, id: item.id })}
                      aria-current={isSelected ? "true" : undefined}
                      className={`flex items-start gap-3 border-l-4 px-4 py-3 ${isSelected ? "border-accent bg-accent-soft" : `${TONE_EDGE[item.tone]} hover:bg-page`}`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium text-ink">{item.name}</span>
                        <span className="block text-xs text-muted">{kindLine(item)}</span>
                        <span className="mt-1 block text-sm text-muted-strong">{item.reason}</span>
                      </span>
                      <ToneChip tone={item.tone} />
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {selected ? (
          <Detail
            item={selected}
            canAct={canAct}
            returnTo={returnTo}
            itemHref={href({ filter, mine, id: selected.id })}
            draftsOutcome={sp.id === selected.id && typeof sp.drafts === "string" ? sp.drafts.slice(0, 40) : null}
            timeZone={timeZone}
          />
        ) : (
          <section className="hidden rounded-xl border border-dashed border-line p-6 text-sm text-muted lg:block">
            When something needs a follow-up, it shows here with the reason and the last activity.
          </section>
        )}
      </div>
    </div>
  );
}
