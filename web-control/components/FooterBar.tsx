import Link from "next/link";
import { Kbd } from "@/components/Panel";
import { shortcuts } from "@/components/mission-view";
import { cn } from "@/lib/utils";

export type Diag = { label: string; value: string; warn?: boolean; /** hide on small screens */ minor?: boolean };

/** Pinned bottom bar: link diagnostics on the left (quiet, always reachable), every keyboard shortcut and the other pages on the right. */
export function FooterBar({ diagnostics, readOnly }: { diagnostics: Diag[]; readOnly: boolean }) {
  return <footer className="sticky bottom-0 z-[1100] flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-t bg-background/95 px-4 py-1.5 text-[11px] text-muted-foreground backdrop-blur">
    <div className="tabular flex min-w-0 flex-wrap gap-x-4 gap-y-0.5 font-mono" aria-label="Link diagnostics">
      {diagnostics.map(d => <span key={d.label} className={cn("whitespace-nowrap", d.minor && "hidden xl:inline")}>{d.label} <b className={cn("font-medium", d.warn ? "text-warn-foreground" : "text-foreground/90")}>{d.value}</b></span>)}
    </div>
    {!readOnly && <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <ul className="m-0 flex list-none flex-wrap items-center gap-x-3 gap-y-1 p-0" aria-label="Keyboard shortcuts">
        {shortcuts.map(s => <li key={s.key} className="flex items-center gap-1.5"><Kbd className={s.wide ? "px-1.5" : undefined}>{s.key}</Kbd>{s.label}</li>)}
      </ul>
      <nav className="flex items-center gap-3" aria-label="Other pages">
        <Link href="/direct" className="hover:text-foreground">Direct</Link>
        <Link href="/agent" className="hover:text-foreground">Agent</Link>
      </nav>
    </div>}
  </footer>;
}

