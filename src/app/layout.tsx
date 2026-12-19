import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { log } from "@/lib/log";
import { getPageIdentity } from "@/server/auth/page-session";
import type { SessionIdentity } from "@/server/auth/provider";
import { contextFromIdentity } from "@/server/auth/resolve";
import { withOrgScope } from "@/server/db/org-scope";

import { NavLink } from "./_components/nav-link";
import { SyncHealthBanner } from "./_components/sync-health-banner";

import "./globals.css";

export const metadata: Metadata = {
  title: "Tracklibute",
  description: "AI Sales Operations for small B2B teams.",
};

const FONTS_URL = "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=Space+Grotesk:wght@500;600;700&display=swap";

/** Org name, signed-in email and the open follow-up count for the sidebar. Never breaks the page. */
async function loadShell(identity: SessionIdentity): Promise<{ orgName: string; email: string; openCount: number } | null> {
  try {
    const auth = await contextFromIdentity(identity);
    if (!auth) return null;
    return await withOrgScope(auth, async (tx) => {
      const [org, user, openCount] = await Promise.all([
        tx.organization.findUnique({ where: { id: auth.organizationId }, select: { name: true } }),
        tx.user.findUnique({ where: { id: auth.userId }, select: { email: true } }),
        tx.recommendation.count({ where: { organizationId: auth.organizationId, status: "OPEN" } }),
      ]);
      return { orgName: org?.name ?? "", email: user?.email ?? "", openCount };
    });
  } catch (err) {
    log.warn("layout.shell_failed", { error: err instanceof Error ? err.name : "unknown" });
    return null;
  }
}

function Brand() {
  return (
    <Link href="/" className="font-display flex items-center gap-2 text-lg font-semibold text-white">
      <span aria-hidden className="inline-block h-6 w-6 rounded-md bg-accent" />
      Tracklibute
    </Link>
  );
}

export default async function RootLayout({ children }: { children: ReactNode }) {
  const identity = await getPageIdentity();
  const shell = identity?.organizationId ? await loadShell(identity) : null;
  return (
    <html lang="en">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="" />
        <link rel="stylesheet" href={FONTS_URL} />
      </head>
      <body className="min-h-screen bg-page font-sans text-ink antialiased">
        {identity?.organizationId ? (
          <div className="md:flex md:min-h-screen">
            <aside className="flex flex-col bg-nav md:sticky md:top-0 md:h-screen md:w-60 md:shrink-0">
              <div className="flex items-center justify-between px-5 py-4 md:py-6">
                <Brand />
              </div>
              <nav aria-label="Main" className="flex gap-1 overflow-x-auto px-3 pb-3 md:flex-1 md:flex-col md:overflow-visible md:pb-0">
                <NavLink href="/" count={shell?.openCount}>
                  Today
                </NavLink>
                <NavLink href="/opportunities">Pipeline health</NavLink>
                <NavLink href="/recommendations">All follow-ups</NavLink>
                <NavLink href="/email">Email</NavLink>
                <NavLink href="/settings/integrations">Integrations</NavLink>
                <NavLink href="/settings/organization" match="/settings/organization">
                  Organization
                </NavLink>
              </nav>
              <div className="hidden border-t border-nav-line px-5 py-4 text-xs text-nav-dim md:block">
                {shell && (
                  <p className="truncate" title={shell.email}>
                    {shell.orgName}
                    {shell.email ? ` · ${shell.email}` : ""}
                  </p>
                )}
                <form method="post" action="/api/auth/logout" className="mt-2">
                  <button type="submit" className="text-nav-text underline-offset-2 hover:text-white hover:underline">
                    Sign out
                  </button>
                </form>
                <p className="mt-3 flex gap-3">
                  <Link href="/privacy" className="hover:text-white hover:underline">
                    Privacy
                  </Link>
                  <Link href="/terms" className="hover:text-white hover:underline">
                    Terms
                  </Link>
                </p>
              </div>
            </aside>
            <div className="min-w-0 flex-1">
              <SyncHealthBanner identity={identity} />
              <main className="mx-auto max-w-6xl px-4 py-6 md:px-8 md:py-8">{children}</main>
              <form method="post" action="/api/auth/logout" className="px-4 pb-6 text-xs md:hidden">
                <button type="submit" className="text-muted underline">
                  Sign out
                </button>
              </form>
            </div>
          </div>
        ) : (
          <>
            <header className="bg-nav">
              <div className="mx-auto flex max-w-3xl items-center gap-4 px-4 py-3">
                <Brand />
                <span className="flex-1" />
                {identity && (
                  <form method="post" action="/api/auth/logout">
                    <button type="submit" className="text-sm text-nav-text underline">
                      Sign out
                    </button>
                  </form>
                )}
              </div>
            </header>
            <main className="mx-auto max-w-3xl px-4 py-8">{children}</main>
            <footer className="mx-auto flex max-w-3xl gap-4 px-4 pb-8 text-xs text-muted">
              <Link href="/privacy" className="hover:underline">
                Privacy Policy
              </Link>
              <Link href="/terms" className="hover:underline">
                Terms of Service
              </Link>
            </footer>
          </>
        )}
      </body>
    </html>
  );
}
