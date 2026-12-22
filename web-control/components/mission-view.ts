// View logic for the dashboard: turns a MissionState into labels, tones, alerts and button rules.
// Pure functions, no React and no side effects, so they can be unit tested in Node (tests/mission-view.test.ts).
// Nothing here sends a command: the page maps a control's `kind` to the same MissionApi call it always made.

import type { ArmPending, LinkPhase, MissionState, OutputPhase } from "@/lib/mission-controller";

export type Tone = "ok" | "warn" | "danger" | "idle" | "neutral";
export type Status = { label: string; tone: Tone };

export const formatCount = (n: number): string => n.toLocaleString("en-US").replace(/,/g, " ");

export function linkStatus(phase: LinkPhase, lostSeconds: number): Status {
  switch (phase) {
    case "disconnected": return { label: "Disconnected", tone: "idle" };
    case "opening": return { label: "Opening port…", tone: "idle" };
    case "no-data": return { label: "No data", tone: "warn" };
    case "no-frames": return { label: "No frames · check baud", tone: "warn" };
    case "waiting": return { label: "Waiting for heartbeat", tone: "idle" };
    case "heartbeat": return { label: "Connected", tone: "ok" };
    case "lost": return { label: `Heartbeat lost ${lostSeconds} s`, tone: "danger" };
    case "failed": return { label: "Failed", tone: "danger" };
    case "port-lost": return { label: "Port lost", tone: "danger" };
  }
}

export function outputStatus(phase: OutputPhase): Status {
  switch (phase) {
    case "idle": return { label: "Idle", tone: "idle" };
    case "sending": return { label: "Sending · 20 Hz", tone: "ok" };
    case "stopped": return { label: "Stopped", tone: "warn" };
    case "error": return { label: "Write error", tone: "danger" };
  }
}

export type ArmedInput = { armPending: ArmPending; linkPhase: LinkPhase; armed: boolean | null };
export function armedStatus({ armPending, linkPhase, armed }: ArmedInput): Status & { armed: boolean } {
  if (armPending === "arm") return { label: "Arming…", tone: "warn", armed: false };
  if (armPending === "disarm") return { label: "Disarming…", tone: "warn", armed: false };
  if (linkPhase === "lost" && armed !== null) return { label: "Unknown", tone: "warn", armed: false };
  if (armed === null) return { label: "—", tone: "idle", armed: false };
  return armed ? { label: "Armed", tone: "danger", armed: true } : { label: "Disarmed", tone: "idle", armed: false };
}

export function controllerStatus(connected: boolean, lost: boolean): Status {
  if (connected) return { label: "Connected", tone: "ok" };
  return lost ? { label: "Lost", tone: "danger" } : { label: "Not detected", tone: "idle" };
}

// ---- what a click on the Armed / Output / Link tiles does ---------------------------------------
// These are the exact rules the status bar has always used; tests pin them so a restyle cannot change them.
export type ArmControl = { kind: "arm" | "disarm"; disabled: boolean };
export type OutputControl = { kind: "start" | "stop"; disabled: boolean; blockedReason: string | null };
export type LinkControl = { kind: "connect" | "disconnect"; disabled: boolean };
type ControlInput = Pick<MissionState, "connected" | "connecting" | "armPending" | "sending" | "startBlockedReason"> & { armed: boolean | null };

export function armControl(s: ControlInput): ArmControl {
  return s.armed
    ? { kind: "disarm", disabled: !s.connected || !!s.armPending }
    : { kind: "arm", disabled: !s.connected || !!s.armPending || s.armed === null };
}
export function outputControl(s: ControlInput): OutputControl {
  return s.sending
    ? { kind: "stop", disabled: false, blockedReason: null }
    : { kind: "start", disabled: !!s.startBlockedReason, blockedReason: s.startBlockedReason };
}
export function linkControl(s: ControlInput): LinkControl {
  return s.connected ? { kind: "disconnect", disabled: false } : { kind: "connect", disabled: s.connecting };
}

// ---- alerts ------------------------------------------------------------------------------------
export type Alert = { id: string; tone: "warn" | "danger"; title: string; detail?: string };
type AlertInput = Pick<MissionState, "banner" | "linkPhase" | "lostSeconds" | "controllerLost" | "outputPhase">;

/** Everything that needs the operator's attention, most severe first. Quiet when nothing is wrong. */
export function deriveAlerts(s: AlertInput): Alert[] {
  const alerts: Alert[] = [];
  if (s.banner) alerts.push({ id: "banner", tone: s.outputPhase === "error" ? "danger" : s.controllerLost ? "danger" : "warn", title: s.banner });
  switch (s.linkPhase) {
    case "lost": alerts.push({ id: "link", tone: "danger", title: `Pixhawk heartbeat lost for ${s.lostSeconds} s`, detail: "Armed state is unknown until it returns." }); break;
    case "port-lost": alerts.push({ id: "link", tone: "danger", title: "Serial port lost", detail: "Output stopped. Reconnect the radio, then press L." }); break;
    case "failed": alerts.push({ id: "link", tone: "danger", title: "Could not open the serial port" }); break;
    case "no-data": alerts.push({ id: "link", tone: "warn", title: "The port is open but sends no data", detail: "Check the radio and cabling." }); break;
    case "no-frames": alerts.push({ id: "link", tone: "warn", title: "Bytes arrive but no MAVLink frames", detail: "The baud rate is probably wrong." }); break;
  }
  return alerts.sort((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger"));
}

/** True while something has gone wrong that the operator must look at (drives the header's red edge). */
export const hasFault = (alerts: Alert[]): boolean => alerts.some(a => a.tone === "danger");

// ---- guidance ----------------------------------------------------------------------------------
type StepInput = Pick<MissionState, "connected" | "connecting" | "linkPhase" | "controller" | "sending" | "telemetry">;
export type Step = { label: string; done: boolean; hint: string };

/** The four steps of a test run, in order, with the first unfinished one telling the operator what to do next. */
export function runSteps(s: StepInput): Step[] {
  return [
    { label: "Link", done: s.connected && s.linkPhase === "heartbeat", hint: s.connected ? "Waiting for the Pixhawk heartbeat" : "Press L to connect to the Pixhawk" },
    { label: "Controller", done: s.controller.connected, hint: "Press any button on the Xbox controller" },
    { label: "Arm", done: s.telemetry.armed === true, hint: "Press A to set MANUAL and arm" },
    { label: "Output", done: s.sending, hint: "Press O to start the 20 Hz control output" },
  ];
}
export const nextStep = (steps: Step[]): Step | null => steps.find(step => !step.done) ?? null;

export const shortcuts: { key: string; label: string; wide?: boolean }[] = [
  { key: "A", label: "Arm" }, { key: "B", label: "Disarm" }, { key: "O", label: "Output" }, { key: "L", label: "Link" }, { key: "Esc", label: "Stop + disarm", wide: true },
];

// ---- GPS ---------------------------------------------------------------------------------------
const fixNames: Record<number, string> = { 0: "No GPS", 1: "No fix", 2: "2D fix", 3: "3D fix", 4: "DGPS", 5: "RTK float", 6: "RTK fixed" };
export function fixStatus(position: { fixType: number; satellites: number } | null): Status & { hasFix: boolean } {
  if (!position) return { label: "No GPS data", tone: "idle", hasFix: false };
  const name = fixNames[position.fixType] ?? `Fix ${position.fixType}`;
  const hasFix = position.fixType >= 2;
  return { label: `${name} · ${position.satellites} sats`, tone: hasFix ? "ok" : "warn", hasFix };
}

export function documentTitle(armed: boolean, sending: boolean, fault: boolean): string {
  if (fault) return "⚠ Fault · Mission";
  if (armed) return `● Armed${sending ? " · sending" : ""} · Mission`;
  return "Mission";
}
