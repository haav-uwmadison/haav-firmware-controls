import Link from "next/link";
import { cn } from "@/lib/utils";

const pages = [{ href: "/", label: "Mission" }, { href: "/direct", label: "Direct" }, { href: "/agent", label: "Agent" }] as const;

/** Small page switcher for the secondary pages (the dashboard itself carries the same links in its footer). */
export function SiteNav({ current }: { current: (typeof pages)[number]["href"] }) {
  return <nav aria-label="Pages" className="flex items-center gap-1 text-[13px]">
    {pages.map(page => <Link key={page.href} href={page.href} aria-current={page.href === current ? "page" : undefined}
      className={cn("rounded-md px-2.5 py-1 transition-colors", page.href === current ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}>{page.label}</Link>)}
  </nav>;
}
