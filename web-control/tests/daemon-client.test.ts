// Liveness (D12): a daemon that goes quiet or disappears is shown as such and drives nothing new. Run with: npm test
import { afterEach, beforeEach, test, mock } from "node:test";
import assert from "node:assert/strict";
import "./support/register.mjs";
import type { DaemonClient as DaemonClientType } from "../lib/daemon-client.ts";

const { DaemonClient } = await import("../lib/daemon-client");
const { initialMissionState } = await import("../lib/mission-controller");
const { armControl, armedStatus, deriveAlerts, linkControl, outputControl } = await import("../components/mission-view");

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  url: string;
  constructor(url: string) { this.url = url; FakeSocket.all.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; this.onclose?.(); }
  // test controls
  open() { this.readyState = 1; }
  deliver(msg: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
async function advance(ms: number) { for (let e = 0; e < ms; e += 20) { mock.timers.tick(20); await flush(); } }
const stateMsg = (patch: Record<string, unknown> = {}) => ({ type: "state", connected: true, linkPhase: "heartbeat", ...patch });
const armedTelemetry = (armed: boolean | null) => ({ ...initialMissionState.telemetry, armed });

let client: DaemonClientType | null = null;
let closedCalls = 0;
const realWebSocket = globalThis.WebSocket;

beforeEach(() => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  FakeSocket.all = []; closedCalls = 0;
  (globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
});
afterEach(() => {
  client?.dispose(); client = null; mock.timers.reset();
  (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
  delete (globalThis as { window?: unknown }).window;
});

function connect(): FakeSocket {
  client = new DaemonClient("ws://127.0.0.1:8765", () => { closedCalls++; });
  client.start();
  const ws = FakeSocket.all[0];
  ws.open();
  ws.deliver({ ...stateMsg(), type: "hello", logs: [], trail: [], version: "test", proto: 1, telemetry: armedTelemetry(false) });
  return ws;
}

test("state flowing at 30 Hz stays live", async () => {
  const ws = connect();
  for (let i = 0; i < 30; i++) { await advance(40); ws.deliver(stateMsg()); }
  assert.equal(client!.getState().liveness, "live");
  assert.equal(client!.getState().stateAgeMs, 0);
});

test("D12: no state for more than 500 ms → stale; the next state makes it live again", async () => {
  const ws = connect();
  await advance(400);
  assert.equal(client!.getState().liveness, "live");
  await advance(300);
  assert.equal(client!.getState().liveness, "stale");
  assert.ok(client!.getState().stateAgeMs >= 600);
  ws.deliver(stateMsg());
  assert.equal(client!.getState().liveness, "live");
  assert.equal(client!.getState().stateAgeMs, 0);
});

test("D12: while stale the page shows a red banner and disables arm, start and connect (stop and disarm stay)", async () => {
  const ws = connect();
  ws.deliver(stateMsg({ telemetry: armedTelemetry(false), startBlockedReason: null }));
  await advance(1200);
  const s = client!.getState();
  assert.equal(s.liveness, "stale");
  const alerts = deriveAlerts(s, "daemon");
  assert.equal(alerts[0].id, "daemon");
  assert.equal(alerts[0].tone, "danger");
  assert.match(alerts[0].title, /not responding for 1\.[0-9] s/);
  const control = { connected: s.connected, connecting: false, armPending: s.armPending, sending: s.sending, startBlockedReason: s.startBlockedReason, armed: false as boolean | null, liveness: s.liveness };
  assert.equal(armControl(control).disabled, true);
  assert.equal(outputControl(control).disabled, true);
  assert.equal(linkControl(control).disabled, true);
  assert.equal(armControl({ ...control, armed: true }).disabled, false, "disarm stays available");
  assert.equal(outputControl({ ...control, sending: true }).disabled, false, "stop stays available");
  assert.equal(armedStatus({ armPending: false, linkPhase: "heartbeat", armed: false, liveness: "stale" }).label, "Unknown");
});

test("D12: while stale only stop, disarm and panic are sent", async () => {
  const ws = connect();
  await advance(800);
  assert.equal(client!.getState().liveness, "stale");
  ws.sent.length = 0;
  client!.arm(); client!.startOutput(); client!.connect(); client!.setMotorSpan(100); client!.setParam("SERVO1_FUNCTION", 0); client!.sendCommand(183, [1, 2000]); client!.handleShortcut("a"); client!.handleShortcut("o");
  assert.deepEqual(ws.sent, []);
  client!.stopOutput("test"); client!.disarm(); client!.panic();
  assert.deepEqual(ws.sent.map((m: Record<string, unknown>) => m.name), ["stopOutput", "disarm", "panic"]);
});

test("D12: socket lost while armed → 'daemon lost', no fallback to the browser backend, reconnects, recovers", async () => {
  const ws = connect();
  ws.deliver(stateMsg({ telemetry: armedTelemetry(true) }));
  ws.drop();
  assert.equal(closedCalls, 0, "did not fall back to the in-browser backend");
  assert.equal(client!.getState().liveness, "lost");
  assert.equal(deriveAlerts(client!.getState(), "daemon")[0].title, "Daemon lost");
  client!.arm(); client!.startOutput();
  assert.equal(ws.sent.length, 0);
  await advance(1100);
  assert.equal(FakeSocket.all.length, 2, "tried to reconnect");
  FakeSocket.all[1].drop();                      // daemon still down
  await advance(1100);
  assert.equal(FakeSocket.all.length, 3, "keeps trying");
  assert.equal(closedCalls, 0);
  const again = FakeSocket.all[2]; again.open();
  again.deliver({ ...stateMsg(), type: "hello", logs: [], trail: [], telemetry: armedTelemetry(true) });
  assert.equal(client!.getState().liveness, "live");
});

test("D12: socket lost while sending also reports 'daemon lost'", () => {
  const ws = connect();
  ws.deliver(stateMsg({ sending: true, outputPhase: "sending" }));
  ws.drop();
  assert.equal(closedCalls, 0);
  assert.equal(client!.getState().liveness, "lost");
});

test("D12: socket lost while ESC outputs are held also reports 'daemon lost'", () => {
  const stored = new Map([["mission.escCalibration", JSON.stringify({ 1: 73, 3: 74 })]]);
  (globalThis as { window?: unknown }).window = { localStorage: { getItem: (k: string) => stored.get(k) ?? null } };
  const ws = connect();
  ws.drop();
  assert.equal(closedCalls, 0);
  assert.equal(client!.getState().liveness, "lost");
});

test("socket lost while idle and disarmed still falls back to the in-browser backend (unchanged)", () => {
  const ws = connect();
  ws.deliver(stateMsg({ telemetry: armedTelemetry(false) }));
  ws.drop();
  assert.equal(closedCalls, 1);
});

test("the in-browser backend is announced by a banner; the daemon backend is not", () => {
  const quiet = { banner: null, linkPhase: "disconnected" as const, lostSeconds: 0, controllerLost: false, outputPhase: "idle" as const };
  assert.deepEqual(deriveAlerts(quiet, "daemon"), []);
  const browser = deriveAlerts(quiet, "browser");
  assert.equal(browser.length, 1);
  assert.equal(browser[0].id, "backend");
  assert.match(browser[0].title, /In-browser backend/);
  assert.match(browser[0].detail ?? "", /hidden or closed/);
});
