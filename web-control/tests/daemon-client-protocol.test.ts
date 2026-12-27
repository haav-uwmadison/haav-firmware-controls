// Tests for lib/daemon-client.ts: how the page reads the daemon's WebSocket messages, what it sends for each
// command, and the protocol-version check that refuses to start output when the page and the daemon disagree.
// The WebSocket is a fake installed on globalThis, so no network is used.
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { DaemonClient, daemonUrl, PROTOCOL_VERSION, protocolProblem } from "../lib/daemon-client.ts";
import { initialMissionState } from "../lib/mission-controller.ts";

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.OPEN;
  sent: Record<string, unknown>[] = [];
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) { FakeWebSocket.instances.push(this); }
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() { this.readyState = 3; this.onclose?.(); }
  // test side
  deliver(message: unknown) { this.onmessage?.({ data: typeof message === "string" ? message : JSON.stringify(message) }); }
}

const realWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
const clients: DaemonClient[] = [];
// The client runs a watchdog and a reconnect timer; mock them so a test neither waits nor leaves them running.
beforeEach(() => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  FakeWebSocket.instances = [];
  (globalThis as { WebSocket: unknown }).WebSocket = FakeWebSocket;
});
afterEach(() => {
  for (const c of clients.splice(0)) c.dispose();
  mock.timers.reset();
  (globalThis as { WebSocket: unknown }).WebSocket = realWebSocket;
});

const hello = (extra: Record<string, unknown> = {}) => ({ type: "hello", ...initialMissionState, connected: true, version: "0.2.0", proto: PROTOCOL_VERSION, logs: [], trail: [], ...extra });
function connect(onClosed?: () => void) {
  const client = new DaemonClient("ws://127.0.0.1:8765", onClosed);
  clients.push(client);
  client.start();
  return { client, ws: FakeWebSocket.instances[0] };
}

// ---- messages ---------------------------------------------------------------------------------

test("hello replaces the state and records the daemon version; the type, version and proto keys are not state", () => {
  const { client, ws } = connect();
  ws.deliver(hello({ baud: "115200", logs: [{ id: 1, time: "t", kind: "info", text: "hi" }], trail: [[43, -89]] }));
  const s = client.getState() as Record<string, unknown>;
  assert.equal(client.version, "0.2.0");
  assert.equal(s.baud, "115200");
  assert.equal(s.type, undefined);
  assert.equal(s.version, undefined);
  assert.equal(s.proto, undefined);
  assert.deepEqual(client.getState().trail, [[43, -89]]);
  assert.equal(client.getState().logs[0].text, "hi");
});

test("state merges over the previous state, log and trail append, trailClear empties", () => {
  const { client, ws } = connect();
  ws.deliver(hello());
  ws.deliver({ type: "state", sending: true, outputPhase: "sending", pwm: { left: 1600, right: 1500, rudder: 1500 } });
  assert.deepEqual({ sending: client.getState().sending, left: client.getState().pwm.left, connected: client.getState().connected }, { sending: true, left: 1600, connected: true });
  ws.deliver({ type: "log", line: { id: 2, time: "t", kind: "warn", text: "w" } });
  assert.equal(client.getState().logs.at(-1)!.text, "w");
  ws.deliver({ type: "trail", point: [1, 2] }); ws.deliver({ type: "trail", point: [3, 4] });
  assert.deepEqual(client.getState().trail, [[1, 2], [3, 4]]);
  ws.deliver({ type: "trailClear" });
  assert.deepEqual(client.getState().trail, []);
});

test("log and trail lists are capped (200 lines, 1200 points)", () => {
  const { client, ws } = connect();
  ws.deliver(hello());
  for (let i = 0; i < 250; i++) ws.deliver({ type: "log", line: { id: i, time: "t", kind: "info", text: String(i) } });
  assert.equal(client.getState().logs.length, 200);
  assert.equal(client.getState().logs.at(-1)!.text, "249");
  for (let i = 0; i < 1300; i++) ws.deliver({ type: "trail", point: [i, i] });
  assert.equal(client.getState().trail.length, 1200);
});

test("params messages add to the table; paramsClear resets it", () => {
  const { client, ws } = connect();
  ws.deliver(hello());
  ws.deliver({ type: "params", items: [{ name: "FS_ACTION", value: 2, type: 2, index: 0 }], count: 2, loading: true });
  ws.deliver({ type: "params", items: [{ name: "FS_TIMEOUT", value: 1.5, type: 9, index: 1 }], count: 2, loading: false });
  const p = client.getState().params;
  assert.deepEqual({ received: p.received, count: p.count, loading: p.loading, v: p.byName["FS_TIMEOUT"].value }, { received: 2, count: 2, loading: false, v: 1.5 });
  ws.deliver({ type: "paramsClear", loading: true });
  assert.deepEqual({ received: client.getState().params.received, loading: client.getState().params.loading }, { received: 0, loading: true });
});

test("malformed and unknown messages are ignored; listeners fire once per applied message", () => {
  const { client, ws } = connect();
  let calls = 0;
  const off = client.subscribe(() => { calls++; });
  ws.deliver("not json"); ws.deliver({ type: "nonsense" }); ws.deliver("42"); ws.deliver("[]");
  assert.equal(calls, 0);
  ws.deliver(hello());
  assert.equal(calls, 1);
  off();
  ws.deliver({ type: "state", sending: true });
  assert.equal(calls, 1);
});

test("KNOWN GAP: a message that is the JSON value null is ignored like other malformed input", { todo: "daemon-client: onMessage reads msg.type before checking msg is an object, so 'null' throws a TypeError" }, () => {
  const { ws } = connect();
  ws.deliver("null");
});

test("closing the socket calls onClosed unless the client was disposed first", () => {
  let closed = 0;
  const a = connect(() => { closed++; });
  a.ws.close();
  assert.equal(closed, 1);
  const b = connect(() => { closed++; });
  b.client.dispose();
  assert.equal(closed, 1);
});

test("daemonUrl uses port 8765 by default", () => assert.equal(daemonUrl(), "ws://127.0.0.1:8765"));

// ---- commands -------------------------------------------------------------------------------------

test("every command goes out as the JSON the daemon expects", () => {
  const { client, ws } = connect();
  client.connect(); client.disconnect(); client.arm(); client.disarm(); client.panic(); client.startOutput(); client.stopOutput("O pressed");
  client.setBaud("115200"); client.setMotorSpan(199.6); client.setMotorReverse("right", true); client.clearTrail(); client.refreshParams();
  client.setParam("FS_ACTION", 2); client.sendCommand(183, [1, 1500]); client.sendCommand(400);
  assert.deepEqual(ws.sent, [
    { name: "connect" }, { name: "disconnect" }, { name: "arm" }, { name: "disarm" }, { name: "panic" }, { name: "startOutput" }, { name: "stopOutput", reason: "O pressed" },
    { name: "setBaud", baud: "115200" }, { name: "setMotorSpan", span: 200 }, { name: "setMotorReverse", motor: "right", reverse: true }, { name: "clearTrail" }, { name: "refreshParams" },
    { name: "setParam", param: "FS_ACTION", value: 2 }, { name: "commandLong", command: 183, params: [1, 1500] }, { name: "commandLong", command: 400, params: [] },
  ]);
});

test("nothing is sent when the socket is not open", () => {
  const { client, ws } = connect();
  ws.readyState = 3;
  client.arm(); client.startOutput(); client.panic();
  assert.deepEqual(ws.sent, []);
});

test("shortcuts: same key map as the in-browser controller, decided from the daemon's last state", () => {
  const { client, ws } = connect();
  const armedState = (armed: boolean | null, extra: Record<string, unknown> = {}) => ws.deliver({ type: "state", connected: true, connecting: false, armPending: false, sending: false, telemetry: { ...initialMissionState.telemetry, armed }, ...extra });
  armedState(false);
  client.handleShortcut("A"); client.handleShortcut("b");
  assert.deepEqual(ws.sent, [{ name: "arm" }]);
  ws.sent.length = 0;
  armedState(true);
  client.handleShortcut("a"); client.handleShortcut("B");
  assert.deepEqual(ws.sent, [{ name: "disarm" }]);
  ws.sent.length = 0;
  armedState(false, { armPending: "arm" });
  client.handleShortcut("a"); client.handleShortcut("b");
  assert.deepEqual(ws.sent, [], "no arm/disarm while one is pending");
  client.handleShortcut("Escape");
  assert.deepEqual(ws.sent, [{ name: "panic" }]);
  ws.sent.length = 0;
  client.handleShortcut("o");
  armedState(false, { sending: true });
  client.handleShortcut("o");
  assert.deepEqual(ws.sent, [{ name: "startOutput" }, { name: "stopOutput", reason: "O pressed" }]);
  ws.sent.length = 0;
  client.handleShortcut("l");
  armedState(false, { connected: false });
  client.handleShortcut("l");
  assert.deepEqual(ws.sent, [{ name: "disconnect" }, { name: "connect" }]);
});

// ---- protocol version -----------------------------------------------------------------------------

test("protocolProblem: null on a match, a specific message for old, missing and newer protocols", () => {
  assert.equal(protocolProblem(PROTOCOL_VERSION, "0.2.0"), null);
  assert.match(protocolProblem(undefined, "0.1.0")!, /mission_daemon 0\.1\.0 is too old.*does not report a protocol version.*Update the daemon/);
  assert.match(protocolProblem("1", "0.1.0")!, /too old/, "a protocol that is not a number counts as missing");
  assert.match(protocolProblem(PROTOCOL_VERSION - 1)!, /needs .*Update the daemon/);
  assert.match(protocolProblem(PROTOCOL_VERSION + 1)!, /newer than this page.*Reload the page/);
  for (const bad of [undefined, 0, 99]) assert.match(protocolProblem(bad)!, /Output is disabled/);
});

test("matching protocol: output can start, nothing is blocked by the version check", () => {
  const { client, ws } = connect();
  ws.deliver(hello({ startBlockedReason: null, banner: null }));
  assert.equal(client.protocolError, null);
  assert.equal(client.getState().startBlockedReason, null);
  assert.equal(client.getState().banner, null);
  client.startOutput();
  client.handleShortcut("o");
  assert.deepEqual(ws.sent, [{ name: "startOutput" }, { name: "startOutput" }]);
});

for (const [label, proto] of [["older", PROTOCOL_VERSION - 1], ["newer", PROTOCOL_VERSION + 1], ["missing (a daemon that predates the check)", undefined]] as const) {
  test(`protocol mismatch (${label}): startOutput and the O key send nothing, and the page shows why`, () => {
    const { client, ws } = connect();
    ws.deliver(hello({ proto, startBlockedReason: null, banner: null }));
    assert.ok(client.protocolError);
    assert.equal(client.getState().startBlockedReason, client.protocolError, "the Output control is disabled with the reason");
    assert.equal(client.getState().banner, client.protocolError, "and the banner explains it");
    client.startOutput();
    client.handleShortcut("o");
    assert.equal(ws.sent.filter(m => m.name === "startOutput").length, 0);
  });
}

test("protocol mismatch survives later state messages that clear the banner and the blocked reason", () => {
  const { client, ws } = connect();
  ws.deliver(hello({ proto: PROTOCOL_VERSION + 1 }));
  ws.deliver({ type: "state", banner: null, startBlockedReason: null });
  assert.equal(client.getState().startBlockedReason, client.protocolError);
  assert.equal(client.getState().banner, client.protocolError);
  client.startOutput();
  assert.deepEqual(ws.sent, []);
});

test("protocol mismatch still lets the operator stop: stop, disarm and panic are not blocked", () => {
  const { client, ws } = connect();
  ws.deliver(hello({ proto: PROTOCOL_VERSION + 1 }));
  client.stopOutput("test"); client.disarm(); client.panic();
  assert.deepEqual(ws.sent.map(m => m.name), ["stopOutput", "disarm", "panic"]);
});

test("a later hello with a matching protocol clears the block (daemon updated and restarted)", () => {
  const { client, ws } = connect();
  ws.deliver(hello({ proto: PROTOCOL_VERSION - 1 }));
  assert.ok(client.protocolError);
  ws.deliver(hello({ startBlockedReason: null, banner: null }));
  assert.equal(client.protocolError, null);
  assert.equal(client.getState().startBlockedReason, null);
  client.startOutput();
  assert.deepEqual(ws.sent, [{ name: "startOutput" }]);
});
