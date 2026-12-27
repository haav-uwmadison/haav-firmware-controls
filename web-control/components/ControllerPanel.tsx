import { Panel, StatusText } from "@/components/Panel";
import { Scope } from "@/components/Scope";
import { controllerStatus } from "@/components/mission-view";
import type { BoatCommand } from "@/lib/boat-control";
import type { ControllerState } from "@/lib/gamepad";
import { cn } from "@/lib/utils";

type Props = { controller: ControllerState; command: BoatCommand; lost: boolean; className?: string };

const series = { left: "var(--series-left)", right: "var(--series-right)", lt: "var(--series-lt)", rt: "var(--series-rt)", rudder: "var(--series-rudder)" };

/** Live graphs of the Xbox controller. Without a controller there is nothing to plot, so one short message replaces four empty graphs. */
export function ControllerPanel({ controller, command, lost, className }: Props) {
  const status = controllerStatus(controller.connected, lost);
  return <Panel className={className} title="Controller"
    meta={<StatusText tone={status.tone} live><span title={controller.id || undefined}>{controller.connected ? "Xbox connected" : lost ? "Controller lost" : "Not detected"}</span></StatusText>}>
    {controller.connected
      ? <div className={cn("grid grid-cols-1 gap-x-4 gap-y-3 px-4 pt-1 pb-4 md:grid-cols-2 lg:grid-cols-1")}>
        <Scope title="Left stick · forward = +1" series={[{ name: "Y", color: series.left, value: controller.ly }]} />
        <Scope title="Right stick · forward = +1" series={[{ name: "Y", color: series.right, value: controller.ry }]} />
        <Scope title="Triggers" range={[0, 1]} series={[{ name: "LT", color: series.lt, value: controller.lt }, { name: "RT", color: series.rt, value: controller.rt }]} />
        <Scope title="Boat command" series={[{ name: "L", color: series.left, value: command.left }, { name: "R", color: series.right, value: command.right }, { name: "Rud", color: series.rudder, value: command.rudder }]} />
      </div>
      : <p className={cn("m-0 px-4 pb-4 text-sm", lost ? "text-danger-foreground" : "text-muted-foreground")}>
        {lost ? "The controller disconnected. Reconnect it and press any button." : "Press any button on the Xbox controller to wake it (the wake-up press never arms). Sticks and triggers are graphed here once it is detected."}
      </p>}
  </Panel>;
}
