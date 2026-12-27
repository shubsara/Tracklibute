import Link from "next/link";

const POINTS = [
  { title: "Keep your CRM", body: "Works on top of HubSpot, Pipedrive or Zoho. Nothing to migrate, and Tracklibute never writes to your CRM." },
  { title: "One list a day", body: "Each morning your team sees the deals and leads that need a follow-up, riskiest first, with the reason." },
  { title: "Read-only Gmail", body: "Matches each rep's emails to deals so silence shows up early. It never sends, deletes or changes email; with your permission it can save a follow-up draft for you to send." },
];

/** Public home page for signed-out visitors. Google's app review needs this page. */
export function Landing() {
  return (
    <div className="space-y-10">
      <section className="space-y-4">
        <h1 className="text-3xl font-semibold md:text-4xl">Never let a deal go quiet.</h1>
        <p className="text-base text-muted-strong">
          Tracklibute is a follow-up assistant for small B2B sales teams. It reads your CRM and your team&rsquo;s Gmail, read-only, and shows which deals and leads need a reply today.
        </p>
        <a href="/login" className="inline-block rounded-lg bg-accent px-5 py-2.5 text-sm font-semibold text-white hover:bg-accent-hover">
          Sign in with Google
        </a>
      </section>

      <section className="grid gap-4 sm:grid-cols-3">
        {POINTS.map((p) => (
          <div key={p.title} className="rounded-xl border border-line bg-white p-4">
            <h2 className="text-sm font-semibold">{p.title}</h2>
            <p className="mt-1 text-sm text-muted">{p.body}</p>
          </div>
        ))}
      </section>

      <section className="space-y-2 rounded-xl border border-line bg-white p-4 text-sm text-muted-strong">
        <h2 className="text-sm font-semibold text-ink">How Tracklibute uses Google data</h2>
        <p>
          Signing in with Google gives Tracklibute your name and email address. If you choose to connect Gmail, Tracklibute reads your emails read-only to match them to your CRM deals and keeps each email&rsquo;s text for 30 days. If you use Draft follow-up and allow it, Tracklibute can also save drafts in your Gmail; it never sends them. Your emails are visible only to you. Tracklibute does not sell this data, use it for ads, or use it to train AI models.
        </p>
        <p>
          Read the <Link href="/privacy" className="text-accent underline">Privacy Policy</Link> for the full details.
        </p>
      </section>
    </div>
  );
}
