import Link from "next/link";

const DAEMON_DOCS = "https://github.com/haav-uwmadison/haav-firmware-controls/blob/main/daemon/README.md";

/** Landing text for old bookmarks of pages that no longer exist (/direct, /agent). Static, no boat logic. */
export function RetiredRoute({ name }: { name: string }) {
  return <main className="mx-auto flex min-h-full max-w-xl flex-col justify-center gap-4 px-6 py-16">
    <h1 className="text-xl font-semibold tracking-tight">The {name} page has been retired</h1>
    <p className="m-0 text-sm text-muted-foreground">Mission control now has one control path: the dashboard, driven by the <code className="font-mono">mission_daemon</code> program on the laptop. The old page carried its own copy of the safety logic and is gone.</p>
    <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-sm text-muted-foreground">
      <li>Stop any old <code className="font-mono">boat_agent.py</code> process; it would hold the daemon&apos;s port, 8765.</li>
      <li>From the repository root run <code className="font-mono">make run</code> (or <code className="font-mono">make sim</code> to try it without a boat).</li>
      <li>Open the dashboard and use it as usual.</li>
    </ol>
    <div className="flex flex-wrap items-center gap-4 text-sm">
      <Link href="/" className="rounded-md bg-primary px-3 py-1.5 font-medium text-primary-foreground">Go to the dashboard</Link>
      <a href={DAEMON_DOCS} className="text-muted-foreground underline underline-offset-4 hover:text-foreground">Daemon setup</a>
    </div>
  </main>;
}
