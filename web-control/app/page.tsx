"use client";

// View only. All boat logic lives in lib/mission-controller.ts; this file maps its state to panels
// and forwards clicks and keys back to it.

import { useCallback, useEffect, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AlertStack } from "@/components/AlertStack";
import { ControllerPanel } from "@/components/ControllerPanel";
import { EscCalibrationPanel } from "@/components/EscCalibrationPanel";
import { FooterBar, type Diag } from "@/components/FooterBar";
import { GpsMapPanel } from "@/components/GpsMap";
import { LogPanel } from "@/components/LogPanel";
import { OutputPanel } from "@/components/OutputPanel";
import { ParametersPanel } from "@/components/ParametersPanel";
import { Panel } from "@/components/Panel";
import { PfdPanel } from "@/components/Pfd";
import { MetaList, StatusBar, type Meta, type Tile } from "@/components/StatusBar";
import { armControl, armedStatus, controllerStatus, deriveAlerts, documentTitle, formatCount, hasFault, linkControl, linkStatus, outputControl, outputStatus, runSteps } from "@/components/mission-view";
import { useCompact } from "@/components/use-compact";
import { controllerToCommand } from "@/lib/boat-control";
import { bauds } from "@/lib/mission-controller";
import { useMission } from "@/lib/use-mission";

export default function Home() {
  const { mission, state, backend, daemonVersion } = useMission();
  const { connected, connecting, telemetry, controller, sending, armPending, linkPhase, startBlockedReason } = state;
  const compact = useCompact();
  const [followBoat, setFollowBoat] = useState(true);
  const handleRefreshParams = useCallback(() => { void mission.refreshParams(); }, [mission]);
  const handleClearTrail = useCallback(() => { mission.clearTrail(); }, [mission]);

  // Keep keystroke handling in the controller; ignore shortcuts while typing in a control.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
      const key = event.key.toLowerCase();
      if (!["escape", "a", "b", "l", "o"].includes(key)) return;
      event.preventDefault(); mission.handleShortcut(key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mission]);

  const armed = armedStatus({ armPending, linkPhase, armed: telemetry.armed, liveness: state.liveness });
  const output = outputStatus(state.outputPhase);
  const link = linkStatus(linkPhase, state.lostSeconds);
  const pad = controllerStatus(controller.connected, state.controllerLost);
  const alerts = deriveAlerts(state, backend);
  const fault = hasFault(alerts);
  const steps = runSteps(state);
  useEffect(() => { document.title = documentTitle(armed.armed, sending, fault); }, [armed.armed, sending, fault]);

  // Each of the three state tiles is also its control (one thing per state): Armed arms/disarms, Output starts/stops, Link connects/disconnects.
  const control = { connected, connecting, armPending, sending, startBlockedReason, armed: telemetry.armed, liveness: state.liveness };
  const arm = armControl(control), out = outputControl(control), lnk = linkControl(control);
  const tiles: Tile[] = [
    {
      id: "armed", label: "Armed", value: armed.label, tone: armed.tone, loud: armed.armed || armed.tone === "warn",
      action: arm.kind === "disarm"
        ? { onClick: () => void mission.disarm(), hint: "disarm", shortcut: "B", disabled: arm.disabled, title: "Disarm (B)" }
        : { onClick: () => void mission.arm(), hint: "arm", shortcut: "A", disabled: arm.disabled, title: "Set MANUAL mode and arm (A)" },
    },
    {
      id: "output", label: "Output", value: output.label, tone: output.tone, loud: output.tone !== "idle",
      action: out.kind === "stop"
        ? { onClick: () => void mission.stopOutput("stopped by user"), hint: "stop", shortcut: "O", title: "Stop control output (O)" }
        : { onClick: () => mission.startOutput(), hint: "start", shortcut: "O", disabled: out.disabled, title: out.blockedReason ?? "Start RC override at 20 Hz (O)" },
    },
    {
      id: "link", label: "Link", value: link.label, tone: link.tone, loud: link.tone === "danger" || link.tone === "warn",
      detail: connected ? state.portLabel : undefined,
      action: lnk.kind === "disconnect"
        ? { onClick: () => void mission.disconnect(), hint: "disconnect", shortcut: "L" }
        : { onClick: () => void mission.connect(), hint: "connect", shortcut: "L", disabled: lnk.disabled, title: `Open the serial port at ${state.baud} baud (L)` },
    },
  ];
  const meta: Meta[] = [
    { label: "Controller", value: pad.label, tone: pad.tone === "idle" ? undefined : pad.tone },
    { label: "Mode", value: telemetry.mode },
    { label: "Battery", value: telemetry.battery },
    { label: "GPS", value: telemetry.gps },
    // speed and heading are on the primary display and the map; the phone view has neither, so it gets them here
    ...(compact ? [{ label: "Speed", value: telemetry.speed }, { label: "Heading", value: telemetry.heading }] : []),
  ];
  const backendLabel = backend === "daemon" && state.liveness === "lost" ? { label: "Daemon lost", tone: "danger" as const, title: "The connection to mission_daemon is gone. Reconnecting." }
    : backend === "daemon" && state.liveness === "stale" ? { label: "Daemon not responding", tone: "danger" as const, title: "mission_daemon has stopped sending state." }
    : backend === "daemon" ? { label: "Daemon", tone: "ok" as const, title: `mission_daemon ${daemonVersion}`.trim() }
    : backend === "browser" ? { label: "Browser backend", tone: "warn" as const, title: "In-browser backend (Web Serial), no daemon found. Output stops if this tab is hidden or closed." }
    : { label: "Looking for daemon…", tone: "idle" as const, title: "Looking for mission_daemon on localhost" };
  const diagnostics: Diag[] = [
    { label: "Vehicle", value: telemetry.vehicle },
    { label: "Port", value: connected ? state.portLabel : "—" },
    { label: "Bytes", value: formatCount(state.bytesIn), minor: true },
    { label: "Frames", value: formatCount(state.frames) },
    { label: "Last msg", value: telemetry.last, minor: true },
    { label: "Read errors", value: String(state.recovered), warn: state.recovered > 0 },
    { label: "Bad CRC", value: String(state.badCrc), warn: state.badCrc > 0 },
    { label: "Backend", value: backend === "daemon" ? `mission_daemon ${daemonVersion}`.trim() : backend === "browser" ? "in-browser (Web Serial)" : "looking for daemon…", minor: true },
  ];

  const baud = connected ? null
    : <Select value={state.baud} onValueChange={b => mission.setBaud(b)}>
      <SelectTrigger size="sm" className="tabular w-[96px] font-mono" aria-label="Baud rate"><SelectValue /></SelectTrigger>
      <SelectContent>{bauds.map(b => <SelectItem key={b} value={b} className="font-mono">{b}</SelectItem>)}</SelectContent>
    </Select>;

  const outputPanel = <OutputPanel phase={state.outputPhase} pwm={state.pwm} overridesSent={state.overridesSent} heartbeatsSent={state.heartbeatsSent}
    motorSpan={state.motorSpan} onMotorSpanChange={span => mission.setMotorSpan(span)} motorReverse={state.motorReverse} onMotorReverseChange={(motor, reverse) => mission.setMotorReverse(motor, reverse)}
    steps={steps} readOnly={compact} format={formatCount} />;
  const gps = <GpsMapPanel position={state.position} trail={state.trail} follow={followBoat} onFollowChange={setFollowBoat} onClearTrail={handleClearTrail} className={compact ? "h-[300px]" : "h-[400px]"} />;
  const log = <LogPanel lines={state.logs} className={compact ? "h-[320px]" : "min-h-[320px] flex-1"} />;

  return <TooltipProvider>
    <div className="flex min-h-screen flex-col">
      <div className="sticky top-0 z-[1100]">
        <StatusBar tiles={tiles} meta={compact ? [] : meta} backend={backendLabel} actions={baud} armed={armed.armed} fault={fault} readOnly={compact} />
        <AlertStack alerts={alerts} />
      </div>
      {compact
        ? <main className="m-0 flex max-w-none flex-1 flex-col gap-3 p-3">
          <MetaList meta={meta} className="rounded-lg border border-border bg-card px-3 py-2" />
          <p className="m-0 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground">Status view. Controlling the boat needs a desktop browser at least 768px wide. The keys A, B, O, L still act; Armed, Output and Link stay pinned at the top, and Esc always stops output and disarms.</p>
          {outputPanel}{gps}{log}
        </main>
        : <main className="m-0 grid max-w-none flex-1 grid-cols-1 gap-4 p-4 lg:grid-cols-[minmax(0,1fr)_320px] xl:grid-cols-[minmax(0,1fr)_380px]">
          <div className="flex min-w-0 flex-col gap-4">
            {outputPanel}
            <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
              {gps}
              <PfdPanel pfd={state.pfd} telemetry={telemetry} connected={connected} className="h-[400px]" />
            </div>
            <Panel title="Tools" bodyClassName="flex flex-col">
              <ToolsTabs mission={mission} state={state} onRefreshParams={handleRefreshParams} />
            </Panel>
          </div>
          <aside className="flex min-w-0 flex-col gap-4">
            <ControllerPanel controller={controller} command={controllerToCommand(controller)} lost={state.controllerLost} />
            {log}
          </aside>
        </main>}
      <FooterBar diagnostics={diagnostics} readOnly={compact} />
    </div>
  </TooltipProvider>;
}

type ToolsProps = { mission: ReturnType<typeof useMission>["mission"]; state: ReturnType<typeof useMission>["state"]; onRefreshParams: () => void };

/**
 * ESC calibration and the parameter table. Both stay mounted while their tab is hidden: the calibration
 * runner cancels itself when its panel unmounts, so switching tabs must never tear it down.
 */
function ToolsTabs({ mission, state, onRefreshParams }: ToolsProps) {
  return <Tabs defaultValue="esc" className="min-h-0 flex-1">
    <div className="px-4 pb-2"><TabsList aria-label="Tools"><TabsTrigger value="esc">ESC calibration</TabsTrigger><TabsTrigger value="params">Parameters</TabsTrigger></TabsList></div>
    <TabsContent value="esc" forceMount className="flex flex-col"><EscCalibrationPanel mission={mission} state={state} className="min-h-0 flex-1" /></TabsContent>
    <TabsContent value="params" forceMount className="flex h-[420px] flex-col"><ParametersPanel params={state.params} connected={state.connected} vehicle={state.telemetry.vehicle} onRefresh={onRefreshParams} className="min-h-0 flex-1" /></TabsContent>
  </Tabs>;
}
