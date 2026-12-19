import type { ReactNode } from "react";

import { LEGAL } from "./details";

/** Shared layout for the public privacy and terms pages. */
export function LegalPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <article className="space-y-4 text-sm leading-6 text-muted-strong [&_a]:text-accent [&_a]:underline [&_h2]:mt-8 [&_h2]:text-base [&_h2]:font-semibold [&_h2]:text-ink [&_li]:ml-5 [&_li]:list-disc [&_strong]:text-ink">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold text-ink">{title}</h1>
        <p className="text-xs text-muted">Effective date: {LEGAL.effectiveDate}</p>
      </header>
      {children}
    </article>
  );
}

export function Mail({ to }: { to: string }) {
  return <a href={`mailto:${to}`}>{to}</a>;
}
