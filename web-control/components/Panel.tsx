import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import type { Tone } from "@/components/mission-view";

const dot: Record<Tone, string> = { ok: "bg-ok", warn: "bg-warn", danger: "bg-danger", idle: "bg-muted-foreground/40", neutral: "bg-foreground/70" };
export const toneText: Record<Tone, string> = { ok: "text-ok-foreground", warn: "text-warn-foreground", danger: "text-danger-foreground", idle: "text-muted-foreground", neutral: "text-foreground" };

/** A small static dot. Colour is the only thing it adds; the label next to it always says the same thing in words. */
export function Dot({ tone, className }: { tone: Tone; className?: string }) {
  return <span aria-hidden className={cn("inline-block size-1.5 shrink-0 rounded-full", dot[tone], className)} />;
}

/** Dot plus a short label: the one way every panel shows a state. */
export function StatusText({ tone, children, className, live }: { tone: Tone; children: ReactNode; className?: string; live?: boolean }) {
  return <span className={cn("inline-flex items-center gap-1.5 text-xs whitespace-nowrap", toneText[tone], className)} role={live ? "status" : undefined}>
    <Dot tone={tone} />{children}
  </span>;
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn("inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-border bg-panel-2 px-1 font-mono text-[10px] leading-none text-muted-foreground", className)}>{children}</kbd>;
}

type PanelProps = { title: string; meta?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string };

/** The one panel style: a flat surface, a quiet 13px title, optional state or controls on the right. */
export function Panel({ title, meta, children, className, bodyClassName }: PanelProps) {
  return <Card className={cn("flex min-h-0 flex-col gap-0 py-0", className)}>
    <div className="flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-1.5">
      <h2 className="m-0 text-[13px] font-medium text-foreground">{title}</h2>
      {meta && <div className="flex flex-wrap items-center gap-x-3 gap-y-1">{meta}</div>}
    </div>
    <div className={cn("min-h-0 flex-1", bodyClassName)}>{children}</div>
  </Card>;
}

/** A row of controls at the top of a panel body (filters, search, refresh). */
export function Toolbar({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn("flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-y border-border/70 px-4 py-1.5", className)}>{children}</div>;
}
