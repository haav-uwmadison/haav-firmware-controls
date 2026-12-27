// Client for mission_daemon (daemon/ at the repo root). The daemon owns the controller and the serial
// port and streams the same MissionState shape the in-browser controller produces, so the page is
// unchanged. Protocol (JSON text frames):
//   daemon -> browser: {type:"hello", ...state, logs:[...], trail:[[lat,lon]...], version, proto}
//                      {type:"state", ...state}            about 30 Hz
//                      {type:"log", line:{id,time,kind,text}}
//                      {type:"trail", point:[lat,lon]} | {type:"trailClear"}
//                      {type:"params", items:[{name,value,type,index}], count, loading} | {type:"paramsClear", loading}
//   browser -> daemon: {name:"connect"|"disconnect"|"startOutput"|"stopOutput"|"arm"|"disarm"|"panic"|"clearTrail"|"refreshParams"}
//                      {name:"setMotorSpan", span} | {name:"setMotorReverse", motor:"left"|"right", reverse} | {name:"setBaud", baud}
//                      {name:"setParam", param, value} | {name:"commandLong", command, params:[...]}

import { escCalibrationPending } from "./esc-calibration";
import type { MissionApi } from "./mission-api";
import { blankParams, initialMissionState, type LogLine, type MissionState, type Param, type TrailPoint } from "./mission-controller";

export const DAEMON_PORT = 8765;
/**
 * Version of the WebSocket protocol this page speaks. The daemon reports its own as `proto` in the hello
 * message (daemon/src/main.cpp, PROTOCOL_VERSION). Bump BOTH when a message or command changes in a way the
 * other side cannot ignore. A mismatch (including a daemon too old to report one) refuses to start output.
 */
export const PROTOCOL_VERSION = 1;

/** Why this page must not drive a daemon that announced `proto`, or null when they match. */
export function protocolProblem(proto: unknown, daemonVersion = ""): string | null {
  if (proto === PROTOCOL_VERSION) return null;
  const who = daemonVersion ? `mission_daemon ${daemonVersion}` : "mission_daemon";
  if (typeof proto !== "number") return `${who} is too old for this page (it does not report a protocol version). Update the daemon and restart it. Output is disabled.`;
  if (proto < PROTOCOL_VERSION) return `${who} speaks protocol ${proto} but this page needs ${PROTOCOL_VERSION}. Update the daemon and restart it. Output is disabled.`;
  return `${who} speaks protocol ${proto}, newer than this page (${PROTOCOL_VERSION}). Reload the page (hard refresh) to get the matching version. Output is disabled.`;
}
/** `?ws=<port>` on the page picks a daemon started with `--ws <port>`; otherwise the default port. */
export function daemonUrl(): string {
  const port = typeof window === "undefined" ? null : Number(new URLSearchParams(window.location.search).get("ws"));
  return `ws://127.0.0.1:${port && Number.isInteger(port) && port > 0 && port < 65536 ? port : DAEMON_PORT}`;
}
const LOG_LIMIT = 200;
/** No state for this long and the page stops trusting (and stops driving from) what it shows. */
export const STATE_STALE_MS = 500;
const WATCHDOG_MS = 100;
const RECONNECT_MS = 1000;
/** Commands that only make the boat safer: still sent while the daemon is stale (a wedged daemon may act on them later). */
const SAFE_WHEN_NOT_LIVE = new Set(["stopOutput", "disarm", "panic"]);

type Hello = Partial<MissionState> & { type: "hello"; logs?: LogLine[]; trail?: TrailPoint[]; version?: string; proto?: unknown };

/** Opens a short-lived socket to see whether the daemon is running. Resolves within `timeoutMs`. */
export function probeDaemon(timeoutMs = 1500, url = daemonUrl()): Promise<boolean> {
  return new Promise(resolve => {
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; resolve(ok); } };
    try {
      const ws = new WebSocket(url);
      const timer = window.setTimeout(() => { finish(false); ws.close(); }, timeoutMs);
      ws.onopen = () => { window.clearTimeout(timer); finish(true); ws.close(); };
      ws.onerror = () => { window.clearTimeout(timer); finish(false); };
    } catch { finish(false); }
  });
}

export class DaemonClient implements MissionApi {
  private state: MissionState = initialMissionState;
  private readonly listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private disposed = false;
  private lastStateAt = 0;
  private watchdog?: ReturnType<typeof setInterval>;
  private reconnect?: ReturnType<typeof setTimeout>;
  private readonly panicListeners = new Set<() => void>();
  version = "";
  /** set from the hello message when the daemon's protocol does not match this page; blocks startOutput() */
  protocolError: string | null = null;

  /**
   * `onClosed` runs when the socket closes while nothing is armed, sending or held by an ESC calibration; the page then
   * falls back to the in-browser backend. If the boat may be moving, the client instead reports "lost" and reconnects.
   */
  constructor(private readonly url = daemonUrl(), private readonly onClosed?: () => void) {}

  getState = (): MissionState => this.state;
  subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  private set(patch: Partial<MissionState>): void {
    const next = { ...this.state, ...patch };
    // Whatever the daemon says next, a protocol mismatch stays visible and keeps the Output control blocked.
    if (this.protocolError) { next.startBlockedReason = this.protocolError; next.banner = this.protocolError; }
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  start(): void {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onmessage = event => { if (this.ws === ws) this.onMessage(String(event.data)); };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.disposed) return;
      if (this.holdsBoat()) {
        // Armed, sending or holding motor outputs: do not quietly swap to another backend. Say so and keep looking for the daemon.
        this.set({ liveness: "lost", stateAgeMs: this.lastStateAt ? Date.now() - this.lastStateAt : 0 });
        this.reconnect = setTimeout(() => { this.reconnect = undefined; if (!this.disposed) this.start(); }, RECONNECT_MS);
      } else this.onClosed?.();
    };
    ws.onerror = () => ws.close();
    this.watchdog ??= setInterval(() => this.checkLiveness(), WATCHDOG_MS);
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.watchdog); this.watchdog = undefined;
    clearTimeout(this.reconnect); this.reconnect = undefined;
    this.ws?.close(); this.ws = null;
  }

  /** The boat may be moving or have its motor outputs held, so losing the daemon is an alarm, not a reason to switch backends. */
  private holdsBoat(): boolean {
    const s = this.state;
    return s.sending || s.telemetry.armed === true || escCalibrationPending();
  }

  /** State-age watchdog: a daemon that keeps its socket open but stops sending state (wedged loop) is as bad as a dead one. */
  private checkLiveness(): void {
    if (this.disposed || !this.ws || this.ws.readyState !== WebSocket.OPEN || !this.lastStateAt) return;
    const age = Date.now() - this.lastStateAt;
    if (age <= STATE_STALE_MS) return;
    const rounded = Math.floor(age / WATCHDOG_MS) * WATCHDOG_MS;
    if (this.state.liveness !== "stale" || this.state.stateAgeMs !== rounded) this.set({ liveness: "stale", stateAgeMs: rounded });
  }

  onPanic(listener: () => void): () => void { this.panicListeners.add(listener); return () => { this.panicListeners.delete(listener); }; }

  private onMessage(text: string): void {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.type) {
      case "hello": {
        const hello = msg as Hello;
        this.version = hello.version ?? "";
        this.protocolError = protocolProblem(hello.proto, this.version);
        const { type: _type, logs, trail, version: _version, proto: _proto, ...rest } = hello;
        void _type; void _version; void _proto;
        this.lastStateAt = Date.now();
        this.set({ ...rest, logs: logs ?? [], trail: trail ?? [], liveness: "live", stateAgeMs: 0 });
        break;
      }
      case "state": {
        const { type: _type, ...rest } = msg as Partial<MissionState> & { type: string };
        void _type;
        this.lastStateAt = Date.now();
        this.set({ ...rest, liveness: "live", stateAgeMs: 0 });
        break;
      }
      case "log": {
        const line = msg.line as LogLine;
        this.set({ logs: [...this.state.logs, line].slice(-LOG_LIMIT) });
        break;
      }
      case "trail": {
        const point = msg.point as TrailPoint;
        this.set({ trail: [...this.state.trail, point].slice(-1200) });
        break;
      }
      case "trailClear": this.set({ trail: [] }); break;
      case "params": {
        // Batched PARAM_VALUEs from the daemon; the full table also rides in hello.
        const { items, count, loading } = msg as { items: Param[]; count: number; loading: boolean };
        const byName = { ...this.state.params.byName };
        for (const p of items) byName[p.name] = p;
        this.set({ params: { byName, count, received: Object.keys(byName).length, loading, updatedAt: Date.now() } });
        break;
      }
      case "paramsClear": this.set({ params: { ...blankParams, loading: !!msg.loading } }); break;
    }
  }

  private send(command: Record<string, unknown>): void {
    if (this.state.liveness !== "live" && !SAFE_WHEN_NOT_LIVE.has(String(command.name))) return;   // no new motion while the daemon's state cannot be trusted
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(command));
  }

  setBaud(baud: string): void { this.send({ name: "setBaud", baud }); }
  setMotorSpan(span: number): void { this.send({ name: "setMotorSpan", span: Math.round(span) }); }
  setMotorReverse(motor: "left" | "right", reverse: boolean): void { this.send({ name: "setMotorReverse", motor, reverse }); }
  clearTrail(): void { this.send({ name: "clearTrail" }); }
  refreshParams(): void { this.send({ name: "refreshParams" }); }
  setParam(name: string, value: number): void { this.send({ name: "setParam", param: name, value }); }
  sendCommand(command: number, params: number[] = []): void { this.send({ name: "commandLong", command, params }); }
  connect(): void { this.send({ name: "connect" }); }
  disconnect(): void { this.send({ name: "disconnect" }); }
  startOutput(): void {
    if (this.protocolError) return;   // the page and the daemon disagree about the protocol: do not start moving the boat
    this.send({ name: "startOutput" });
  }
  stopOutput(reason: string): void { this.send({ name: "stopOutput", reason }); }
  arm(): void { this.send({ name: "arm" }); }
  disarm(): void { this.send({ name: "disarm" }); }
  panic(): void { for (const listener of this.panicListeners) listener(); this.send({ name: "panic" }); }
  /** Same key map as MissionController.handleShortcut, decided from the daemon's last state. */
  handleShortcut(key: string): void {
    const s = this.state;
    switch (key.toLowerCase()) {
      case "escape": this.panic(); break;
      case "a": if (s.connected && s.telemetry.armed === false && !s.armPending) this.arm(); break;
      case "b": if (s.connected && s.telemetry.armed !== false && !s.armPending) this.disarm(); break;
      case "l": if (!s.connecting) { if (s.connected) this.disconnect(); else this.connect(); } break;
      case "o": if (s.sending) this.stopOutput("O pressed"); else this.startOutput(); break;
    }
  }
}
