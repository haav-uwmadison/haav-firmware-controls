import { AlertTriangleIcon, OctagonAlertIcon } from "lucide-react";
import type { Alert } from "@/components/mission-view";
import { cn } from "@/lib/utils";

/** Full-width notices under the header for anything the operator must see: a failsafe that fired, a lost link. Renders nothing when all is well. */
export function AlertStack({ alerts }: { alerts: Alert[] }) {
  if (alerts.length === 0) return null;
  return <div className="flex flex-col" data-testid="alerts">
    {alerts.map(alert => {
      const Icon = alert.tone === "danger" ? OctagonAlertIcon : AlertTriangleIcon;
      return <div key={alert.id} role="alert" className={cn("flex items-center gap-3 border-b px-4 py-2 text-sm", alert.tone === "danger" ? "border-danger/40 bg-danger/15 text-danger-foreground" : "border-warn/30 bg-warn/10 text-warn-foreground")}>
        <Icon className="size-4 shrink-0" aria-hidden />
        <span className="font-medium">{alert.title}</span>
        {alert.detail && <span className="text-foreground/70">{alert.detail}</span>}
      </div>;
    })}
  </div>;
}
