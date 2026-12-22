import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

type Props = {
  label: string;
  /** current value in the same units as min/max (PWM microseconds) */
  value: number;
  min?: number;
  max?: number;
  center?: number;
  color?: string;
  unit?: string;
  leftLabel?: string;
  rightLabel?: string;
  /** symmetric limit around the centre, in the same units; the region beyond it is shaded */
  limit?: number;
  /** dim the number while nothing is being sent */
  live?: boolean;
  /** extra control shown on the label row, for example a reverse toggle */
  action?: ReactNode;
  className?: string;
};

/**
 * Centre-zero bar from min to max, filling away from the centre.
 * Custom on purpose (plan decision 9A): shadcn Progress only fills from one end.
 */
export function BipolarGauge({ label, value, min = 1000, max = 2000, center = 1500, color = "var(--live)", unit = "µs", leftLabel, rightLabel, limit, live = true, action, className }: Props) {
  const clamped = Math.min(max, Math.max(min, value));
  const centerPct = ((center - min) / (max - min)) * 100;
  const valuePct = ((clamped - min) / (max - min)) * 100;
  const left = Math.min(centerPct, valuePct);
  const width = Math.abs(valuePct - centerPct);
  const limitPct = limit === undefined ? null : (limit / (max - min)) * 100;
  return <div className={cn("flex min-w-0 flex-col", className)}>
    <div className="flex min-h-6 items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      {action}
    </div>
    <div className={cn("tabular mt-0.5 mb-2.5 font-mono text-[28px] leading-none font-semibold transition-colors", live ? "text-foreground" : "text-muted-foreground")}>
      {Math.round(value)} <span className="text-xs font-normal text-muted-foreground">{unit}</span>
    </div>
    <div className="relative h-1.5 rounded-full bg-muted" role="meter" aria-valuemin={min} aria-valuemax={max} aria-valuenow={Math.round(value)} aria-label={label}>
      {limitPct !== null && <>
        <div className="absolute inset-y-0 left-0 rounded-l-full bg-[repeating-linear-gradient(135deg,transparent_0_3px,#2f2f35_3px_4px)]" style={{ width: `${Math.max(0, centerPct - limitPct)}%` }} aria-hidden />
        <div className="absolute inset-y-0 right-0 rounded-r-full bg-[repeating-linear-gradient(135deg,transparent_0_3px,#2f2f35_3px_4px)]" style={{ width: `${Math.max(0, 100 - centerPct - limitPct)}%` }} aria-hidden />
      </>}
      <div className="absolute -top-1 h-3.5 w-px bg-muted-foreground/60" style={{ left: `${centerPct}%` }} />
      <div className="absolute top-0 h-1.5 rounded-full" style={{ left: `${left}%`, width: `${width}%`, background: color, opacity: live ? 1 : 0.5 }} />
    </div>
    <div className="tabular mt-1.5 flex justify-between font-mono text-[10px] text-muted-foreground">
      <span>{leftLabel ?? min}</span><span>{center}</span><span>{rightLabel ?? max}</span>
    </div>
  </div>;
}
