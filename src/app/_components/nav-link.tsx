"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";

/** Sidebar link that highlights itself on its own section. */
export function NavLink({ href, match, children, count }: { href: string; match?: string; children: ReactNode; count?: number }) {
  const pathname = usePathname() ?? "/";
  const prefix = match ?? href;
  const active = prefix === "/" ? pathname === "/" : pathname === prefix || pathname.startsWith(`${prefix}/`);
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={`flex items-center justify-between gap-2 rounded-lg px-3 py-2 text-sm transition-colors ${
        active ? "bg-nav-active font-medium text-white" : "text-nav-text hover:bg-nav-active/60 hover:text-white"
      }`}
    >
      <span>{children}</span>
      {count !== undefined && count > 0 && (
        <span className="rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-white">{count}</span>
      )}
    </Link>
  );
}
