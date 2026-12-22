"use client";

import { useEffect, useRef, useState } from "react";
import { Panel, StatusText } from "@/components/Panel";
import { Scope } from "@/components/Scope";
import { SiteNav } from "@/components/SiteNav";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

type Bridge = {
  connected?: boolean; sending?: boolean; armed?: boolean; rudderHold?: boolean; mode?: string; vehicle?: string;
  gps?: string; battery?: string; lastMessage?: string; frames?: number; overridesSent?: number;
  controller?: string | null;
  axes?: { left: number; right: number; lt: number; rt: number; a: boolean; b: boolean };
  pwm?: { left: number; right: number; rudder: number };
  errors?: string[];
};
const blank: Bridge = { axes: { left: 0, right: 0, lt: 0, rt: 0, a: false, b: false }, pwm: { left: 1500, right: 1500, rudder: 1500 } };

export default function BackgroundAgentPage() {
  const [token, setToken] = useState("");
  const [bridge, setBridge] = useState<Bridge>(blank);
  const [connected, setConnected] = useState(false);
  const [message, setMessage] = useState("Local laptop agent disconnected");
  const [logs, setLogs] = useState<string[]>(["Start boat_agent.py in Terminal, then paste its one-time token here."]);
  const socket = useRef<WebSocket | null>(null);

  useEffect(() => {
    setToken(localStorage.getItem("haav-local-agent-token") ?? "");
    return () => socket.current?.close();
  }, []);

  const log = (line: string) => setLogs(old => [`${new Date().toLocaleTimeString()}  ${line}`, ...old].slice(0, 40));
  const connect = () => {
    if (!token.trim()) { log("Paste the token printed in the agent terminal first."); return; }
    socket.current?.close();
    localStorage.setItem("haav-local-agent-token", token.trim());
    setMessage("Connecting to laptop agent…");
    const ws = new WebSocket("ws://127.0.0.1:8765");
    socket.current = ws;
    ws.onopen = () => { if (socket.current === ws) ws.send(JSON.stringify({ token: token.trim() })); };
    ws.onmessage = event => {
      if (socket.current !== ws) return;
      let data: Bridge & { type?: string; action?: string; message?: string };
      try { data = JSON.parse(event.data); } catch { return; }
      if (data.type === "error") { log(data.message ?? "Agent error"); return; }
      setBridge(data);
      setConnected(true);
      setMessage(data.connected ? "Pixhawk + laptop agent connected" : "Laptop agent connected; waiting for Pixhawk");
      if (data.type === "ack") log(`Agent accepted: ${data.action}`);
    };
    ws.onerror = () => {
      if (socket.current !== ws) return;
      setConnected(false); setMessage("Cannot reach laptop agent"); log("Could not reach ws://127.0.0.1:8765. Check the terminal agent and browser local-network permission.");
    };
    ws.onclose = () => {
      if (socket.current !== ws) return;
      setConnected(false); setBridge(blank); setMessage("Local laptop agent disconnected");
    };
  };
  const disconnect = () => {
    const ws = socket.current;
    socket.current = null;
    ws?.close();
    setConnected(false);
    setBridge(blank);
    setMessage("Local laptop agent disconnected");
  };
  const send = (action: string) => {
    if (!socket.current || socket.current.readyState !== WebSocket.OPEN) { log("Connect to the laptop agent first."); return; }
    socket.current.send(JSON.stringify({ action }));
  };

  const axes = bridge.axes ?? blank.axes!;
  const pwm = bridge.pwm ?? blank.pwm!;

  return <main className="m-0 mx-auto flex min-h-screen max-w-[1200px] flex-col gap-4 p-4 text-sm md:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-col gap-1"><SiteNav current="/agent" /><h1 className="mt-2 text-xl font-semibold tracking-tight">Laptop MAVLink agent</h1><p className="m-0 text-xs text-muted-foreground">Background control: the laptop process keeps running when this tab is hidden.</p></div>
      <StatusText tone={connected ? "ok" : "idle"} live className="text-[13px]">{message}</StatusText>
    </header>
    <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2.5 text-sm text-warn-foreground"><b>Props off for bench tests.</b> <span className="text-foreground/80">The laptop agent owns the Xbox controller, serial port, and control loop; it continues when this page is backgrounded. Chrome may ask to allow Mission Control to access the laptop local network.</span></div>

    <Panel title="Agent connection" bodyClassName="flex flex-wrap items-end gap-2 px-4 pb-4">
      <label className="flex min-w-[260px] flex-1 flex-col gap-1 text-xs text-muted-foreground" htmlFor="local-token">One-time token from Terminal
        <Input id="local-token" type="password" autoComplete="off" spellCheck={false} value={token} onChange={e => setToken(e.target.value)} disabled={connected} placeholder="Paste token from boat_agent.py" className="h-9" />
      </label>
      <Button onClick={connect} disabled={connected}>Connect agent</Button>
      <Button variant="outline" onClick={disconnect} disabled={!connected}>Disconnect</Button>
    </Panel>

    <section aria-label="Telemetry" className="m-0 grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
      <Readout label="Vehicle" value={bridge.vehicle ?? "—"}/><Readout label="Mode" value={bridge.mode ?? "—"}/><Readout label="Armed" value={bridge.armed ? "ARMED" : "Disarmed"} tone={bridge.armed ? "danger" : undefined}/><Readout label="GPS" value={bridge.gps ?? "—"}/>
      <Readout label="Battery" value={bridge.battery ?? "—"}/><Readout label="Last message" value={bridge.lastMessage ?? "—"}/><Readout label="Frames" value={String(bridge.frames ?? 0)}/><Readout label="Overrides" value={String(bridge.overridesSent ?? 0)}/>
    </section>

    <Panel title="Controller" bodyClassName="grid grid-cols-1 gap-x-6 gap-y-4 px-4 pb-4 lg:grid-cols-2">
      <Scope title="Left stick → left thruster" series={[{ name: "Left", color: "var(--series-left)", value: axes.left }]}/>
      <Scope title="Right stick → right thruster" series={[{ name: "Right", color: "var(--series-right)", value: axes.right }]}/>
      <Scope title="Triggers → rudder" range={[0, 1]} series={[{ name: "LT", color: "var(--series-lt)", value: axes.lt }, { name: "RT", color: "var(--series-rt)", value: axes.rt }]}/>
      <Scope title="PWM preview" series={[{ name: "Left", color: "var(--series-left)", value: (pwm.left - 1500) / 500 }, { name: "Right", color: "var(--series-right)", value: (pwm.right - 1500) / 500 }, { name: "Rudder", color: "var(--series-rudder)", value: (pwm.rudder - 1500) / 500 }]}/>
    </Panel>

    <section className="flex flex-wrap items-center gap-2">
      {bridge.sending ? <Button variant="destructive" onClick={() => send("stop")}>Stop output</Button> : <Button onClick={() => send("start")} disabled={!connected || !bridge.connected || !bridge.controller}>Start output</Button>}
      <Button variant="outline" onClick={() => send("arm")} disabled={!connected || !bridge.connected}>MANUAL + arm</Button>
      <Button variant="destructive" onClick={() => send("disarm")} disabled={!connected || !bridge.connected}>Disarm</Button>
      <span className="ml-auto text-xs text-muted-foreground">A = arm / B = disarm · LT/RT steer rudder · ESC in Terminal stops the agent</span>
    </section>
    {bridge.rudderHold && <div role="status" className="rounded-md border border-ok/40 bg-ok/10 px-3 py-2 text-xs text-ok-foreground">Disarmed: the laptop agent is holding the rudder centered.</div>}
    <div className="grid grid-cols-3 gap-2"><Readout label="Left motor PWM" value={String(pwm.left)}/><Readout label="Right motor PWM" value={String(pwm.right)}/><Readout label="Rudder PWM" value={String(pwm.rudder)}/></div>
    <pre className="m-0 min-h-[100px] overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-xs text-muted-foreground">{[...logs, ...(bridge.errors ?? [])].join("\n")}</pre>
  </main>;
}

function Readout({ label, value, tone }: { label: string; value: string; tone?: "danger" }) {
  return <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2"><div className="truncate text-[11px] text-muted-foreground">{label}</div><div className={`tabular truncate pt-0.5 font-mono text-[13px] ${tone === "danger" ? "text-danger-foreground" : "text-foreground"}`}>{value}</div></div>;
}
