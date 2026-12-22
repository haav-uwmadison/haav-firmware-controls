"use client";

import dynamic from "next/dynamic";
import { Toggle } from "@/components/ui/toggle";
import { Panel, StatusText } from "@/components/Panel";
import { fixStatus } from "@/components/mission-view";

import type { BoatPosition, TrailPoint } from "@/lib/mission-controller";
export type { BoatPosition, TrailPoint };

type Props = {
  position: BoatPosition | null;
  trail: TrailPoint[];
  follow: boolean;
  onFollowChange: (follow: boolean) => void;
  onClearTrail: () => void;
  className?: string;
};

// Leaflet touches `window` at import time, so the map itself is loaded client-side only.
const LeafletMap = dynamic(() => import("./LeafletMap").then(m => m.LeafletMap), { ssr: false, loading: () => <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Loading map…</div> });

/** GPS map panel: boat position, heading and trail on dark tiles. */
export function GpsMapPanel({ position, trail, follow, onFollowChange, onClearTrail, className }: Props) {
  const fix = fixStatus(position);
  const hasFix = fix.hasFix && !!position;
  return <Panel className={className} title="GPS" bodyClassName="relative"
    meta={<>
      {position && <span className="tabular hidden font-mono text-[11px] text-muted-foreground 2xl:inline">{position.lat.toFixed(6)}, {position.lon.toFixed(6)}{position.heading !== null && ` · ${Math.round(position.heading)}°`}</span>}
      <StatusText tone={fix.tone} live>{fix.label}</StatusText>
      <Toggle size="sm" pressed={follow} onPressedChange={onFollowChange} className="h-6 px-2 text-[11px]" aria-label="Keep the map centred on the boat">Follow</Toggle>
      <button type="button" onClick={onClearTrail} className="h-6 rounded-md px-2 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50 disabled:hover:bg-transparent" disabled={trail.length === 0}>Clear trail</button>
    </>}>
    <div className="absolute inset-0 overflow-hidden rounded-b-xl border-t border-border/70">
      <LeafletMap position={hasFix ? position : null} trail={trail} follow={follow} />
    </div>
    {!hasFix && <div className="pointer-events-none absolute inset-x-0 top-px bottom-0 z-[1000] flex items-center justify-center rounded-b-xl bg-background/70 px-6 text-center text-sm text-muted-foreground">{position ? "Waiting for a GPS fix" : "No position yet. Connect to the Pixhawk."}</div>}
  </Panel>;
}
