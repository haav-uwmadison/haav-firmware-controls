import type { ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dot, Kbd, toneText } from "@/components/Panel";
import type { Tone } from "@/components/mission-view";
import { cn } from "@/lib/utils";

export type TileAction = { onClick: () => void; /** verb shown on the tile, for example "arm" */ hint: string; shortcut: string; disabled?: boolean; title?: string };
/** One of the three things the operator watches and acts on: Armed, Output, Link. The tile is also its button. */
export type Tile = { id: string; label: string; value: string; detail?: string; tone: Tone; /** tint the whole tile, not only the dot */ loud?: boolean; action: TileAction };
export type Meta = { label: string; value: string; tone?: Tone };

const loudTile: Partial<Record<Tone, string>> = {
  danger: "border-danger/60 bg-danger/15",
  warn: "border-warn/50 bg-warn/10",
  ok: "border-ok/40 bg-ok/10",
};

function TileView({ tile, readOnly }: { tile: Tile; readOnly: boolean }) {
  const { action } = tile;
  const surface = cn("flex min-w-0 flex-col gap-0.5 rounded-lg border px-3 py-1.5 text-left", tile.loud ? loudTile[tile.tone] : "border-border bg-card");
  const body = <>
    <span className="flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
      <span>{tile.label}</span>
      {!readOnly && <span className="flex items-center gap-1">{!action.disabled && <span>{action.hint}</span>}<Kbd>{action.shortcut}</Kbd></span>}
    </span>
    <span className={cn("flex items-center gap-2 text-[17px] leading-tight font-semibold", toneText[tile.tone === "idle" ? "neutral" : tile.tone])} role="status" aria-live="polite">
      <Dot tone={tile.tone} className="size-2" /><span className={cn("truncate", tile.tone === "idle" && "text-foreground/70")}>{tile.value}</span>
    </span>
    {tile.detail && <span className="tabular truncate text-[11px] text-muted-foreground">{tile.detail}</span>}
  </>;
  if (readOnly) return <div data-testid={`tile-${tile.id}`} className={surface}>{body}</div>;
  return <button type="button" data-testid={`tile-${tile.id}`} onClick={action.onClick} disabled={action.disabled} title={action.title ?? action.hint}
    aria-label={`${tile.label}: ${tile.value}. ${action.title ?? action.hint}`}
    className={cn(surface, "min-w-[10.5rem] cursor-pointer transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-card")}>{body}</button>;
}

type Props = { tiles: Tile[]; meta: Meta[]; backend: { label: string; tone: Tone; title: string }; actions: ReactNode; armed: boolean; fault: boolean; readOnly: boolean };

/**
 * Header: brand, the three state tiles, then quieter context (controller, mode, battery, GPS) and settings.
 * The tiles stay neutral while nothing is happening; armed, sending and faults tint them and the header edge,
 * so a change of state is visible from across the room.
 */
export function StatusBar({ tiles, meta, backend, actions, armed, fault, readOnly }: Props) {
  return <header className={cn("border-t-2 border-b bg-background/95 backdrop-blur", armed ? "border-t-danger" : "border-t-transparent", fault ? "border-b-danger/70" : "border-b-border")}>
    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 px-4 py-2.5">
      <div className="flex flex-col leading-tight">
        <span className="text-[15px] font-semibold tracking-tight">Mission</span>
        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground" title={backend.title}><Dot tone={backend.tone} />{backend.label}</span>
      </div>
      <div className={cn("grid gap-2", readOnly ? "w-full grid-cols-1 min-[420px]:grid-cols-3" : "grid-cols-3")}>{tiles.map(tile => <TileView key={tile.id} tile={tile} readOnly={readOnly} />)}</div>
      <dl className={cn("m-0 flex flex-wrap gap-x-5 gap-y-1", readOnly ? "w-full" : "order-last w-full min-[1360px]:order-none min-[1360px]:w-auto")}>
        {meta.map(item => <div key={item.label} className="flex min-w-0 flex-col leading-tight">
          <dt className="text-[11px] text-muted-foreground">{item.label}</dt>
          <dd className={cn("tabular m-0 truncate text-[13px] font-medium", item.tone ? toneText[item.tone] : "text-foreground")}>{item.value}</dd>
        </div>)}
      </dl>
      <div className={cn("ml-auto flex items-center gap-2", readOnly && "hidden")}>
        {actions}
        <Button asChild variant="outline" size="sm">
          <a href="https://grafana.haav.build/" target="_blank" rel="noreferrer" aria-label="Open Grafana in a new tab">Grafana <ExternalLink aria-hidden="true" /></a>
        </Button>
      </div>
    </div>
  </header>;
}
