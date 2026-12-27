#!/usr/bin/env node
// DEV ONLY. A stand-in for mission_daemon so the dashboard can be driven through every state (idle,
// connected, armed, sending, failsafe, GPS fix) without a boat, a Pixhawk or a controller.
//
// It speaks the daemon's WebSocket protocol (see lib/daemon-client.ts), reacts to the same commands
// with a simplified state machine, and records every command it receives so two builds of the UI can
// be compared. It lives outside app/, components/ and lib/, so it is never part of the production build.
//
//   node dev/mock-daemon.mjs [--port 8765]
//   open http://localhost:3000/?ws=8765
//
// Scenario control (plain HTTP on the same port):
//   GET /scenario/<idle|connected|ready|driving|failsafe|link-lost|gps>   jump to a state
//   GET /flag/gps/1                   give the boat a GPS fix and a trail
//   GET /flag/proto/<n|none>          what protocol version the hello announces (default 1 = matches the page); anything else makes the page refuse to start output
//   GET /flag/controller/<0|1>        plug / unplug the (fake) Xbox controller; unplugging while sending is the failsafe
//   GET /flag/freeze/<0|1>             stop (1) or resume (0) the 30 Hz state stream while keeping sockets open: a wedged daemon
//   GET /flag/kick                     close every dashboard socket (the daemon "crashes"; the dashboard may reconnect at once)
//   GET /commands                      JSON list of commands received since the last reset
//   GET /reset                         back to idle, clear the command list
// It never opens a serial port and never talks to hardware.

import { createServer } from "node:http";
import { createHash } from "node:crypto";

const argPort = process.argv.indexOf("--port");
const PORT = argPort > 0 ? Number(process.argv[argPort + 1]) : 8765;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const NEUTRAL = 1500;

// ---- state -------------------------------------------------------------------------------------
const noController = { connected: false, id: "", lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, a: false, b: false, time: 0 };
const blankTelemetry = { vehicle: "—", mode: "—", armed: null, gps: "—", battery: "—", speed: "—", heading: "—", last: "—" };
const initial = () => ({
  connected: false, connecting: false, linkPhase: "disconnected", lostSeconds: 0, baud: "57600", portLabel: "—",
  telemetry: { ...blankTelemetry }, frames: 0, bytesIn: 0, recovered: 0, badCrc: 0,
  position: null, pfd: { rollDeg: null, pitchDeg: null, yawRateDps: null, speedMps: null, headingDeg: null },
  controller: { ...noController }, controllerLost: false,
  sending: false, outputPhase: "idle", pwm: { left: NEUTRAL, right: NEUTRAL, rudder: NEUTRAL }, overridesSent: 0, heartbeatsSent: 0, banner: null,
  armPending: false, motorSpan: 250, motorReverse: { left: false, right: false }, lastAck: null,
  startBlockedReason: "Connect to the Pixhawk first",
});

let S = initial();
let logs = [];
let trail = [];
let params = { byName: {}, count: 0, received: 0, loading: false, updatedAt: 0 };
let commands = [];
let logId = 0, ackSeq = 0, t0 = Date.now();
const timers = new Set();
const clients = new Set();
let frozen = false;

const later = (ms, fn) => { const h = setTimeout(() => { timers.delete(h); fn(); }, ms); timers.add(h); };
const clearTimers = () => { for (const h of timers) clearTimeout(h); timers.clear(); };

// ---- websocket plumbing (RFC 6455, text frames only) ---------------------------------------------
function frame(text) {
  const data = Buffer.from(text);
  const n = data.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
  return Buffer.concat([head, data]);
}
function parseFrames(socket, chunk, onText) {
  socket.buf = Buffer.concat([socket.buf ?? Buffer.alloc(0), chunk]);
  for (;;) {
    const b = socket.buf;
    if (b.length < 2) return;
    const op = b[0] & 15; let len = b[1] & 127, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
    const masked = (b[1] & 128) !== 0;
    if (b.length < off + (masked ? 4 : 0) + len) return;
    const mask = masked ? b.subarray(off, off + 4) : null; if (masked) off += 4;
    const payload = Buffer.from(b.subarray(off, off + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    socket.buf = b.subarray(off + len);
    if (op === 8) { socket.end(); return; }
    if (op === 9) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
    if (op === 1) onText(payload.toString());
  }
}
const send = (socket, obj) => { if (!socket.destroyed) socket.write(frame(JSON.stringify(obj))); };
const broadcast = obj => { for (const c of clients) send(c, obj); };

// ---- state helpers -------------------------------------------------------------------------------
const clock = () => new Date().toLocaleTimeString("en-GB", { hour12: false });
function log(kind, text) {
  const line = { id: ++logId, time: clock(), kind, text };
  logs = [...logs, line].slice(-200);
  broadcast({ type: "log", line });
}
const wire = () => { const { ...rest } = S; return rest; };
const push = patch => {
  S = { ...S, ...patch };
  S.startBlockedReason = !S.connected ? "Connect to the Pixhawk first" : !S.controller.connected ? "Press any button on the Xbox controller first" : null;
};
// proto = the protocol version the page expects (lib/daemon-client.ts PROTOCOL_VERSION); GET /flag/proto/<n|none> changes what the mock announces.
let proto = 1;
const hello = () => ({ type: "hello", ...wire(), logs, trail, params, version: "mock", ...(proto === null ? {} : { proto }) });

const applyDeadzone = v => (Math.abs(v) < 0.1 ? 0 : (v - Math.sign(v) * 0.1) / 0.9);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function pwmFrom(c) {
  const span = S.motorSpan;
  const l = applyDeadzone(c.ly) * (S.motorReverse.left ? -1 : 1), r = applyDeadzone(c.ry) * (S.motorReverse.right ? -1 : 1);
  return { left: Math.round(NEUTRAL + l * span), right: Math.round(NEUTRAL + r * span), rudder: Math.round(NEUTRAL + clamp(c.rt - c.lt, -1, 1) * 500) };
}

function setLinkUp() {
  push({
    connected: true, connecting: false, linkPhase: "heartbeat", portLabel: "FT231X · /dev/cu.usbserial-MOCK",
    telemetry: { vehicle: "Surface boat", mode: "MANUAL", armed: false, gps: "No 3D fix · 4 sats", battery: "12.41 V · 86%", speed: "0.0 kn", heading: "—", last: "ATTITUDE · 1/1" },
    pfd: { rollDeg: 0.8, pitchDeg: -0.4, yawRateDps: 0, speedMps: 0, headingDeg: 118 },
    frames: 120, bytesIn: 9800,
  });
}
function plugController(on) {
  if (on) push({ controller: { ...noController, connected: true, id: "Xbox Wireless Controller (STANDARD GAMEPAD)" }, controllerLost: false });
  else {
    const wasSending = S.sending;
    push({ controller: { ...noController } });
    if (wasSending) failsafeStop();
  }
}
/** What the real daemon does when the controller disappears mid-run: stop output, neutral, disarm. */
function failsafeStop() {
  push({
    sending: false, outputPhase: "stopped", controllerLost: true, pwm: { left: NEUTRAL, right: NEUTRAL, rudder: NEUTRAL },
    banner: "Controller lost: outputs set to neutral and disarm sent.", telemetry: { ...S.telemetry, armed: false },
  });
  log("warn", "Control output stopped: controller disconnected");
  log("info", "Sent neutral RC override + disarm");
  later(3000, () => { if (S.outputPhase === "stopped") push({ outputPhase: "idle" }); });
}
function addGps() {
  const base = [43.0995, -89.41];
  trail = Array.from({ length: 80 }, (_, i) => [base[0] + Math.sin(i / 14) * 0.0007 + i * 0.000012, base[1] + i * 0.00002]);
  const last = trail[trail.length - 1];
  push({
    telemetry: { ...S.telemetry, gps: "Fix 3 · 11 sats", speed: "2.3 kn", heading: "72°" },
    position: { lat: last[0], lon: last[1], heading: 72, fixType: 3, satellites: 11, time: Date.now() },
    pfd: { ...S.pfd, speedMps: 1.18, headingDeg: 72 },
  });
}
function seedParams() {
  const names = [["ARMING_CHECK", 1, 6], ["BATT_MONITOR", 4, 2], ["FRAME_CLASS", 2, 2], ["RC1_MIN", 1000, 4], ["RC1_MAX", 2000, 4], ["RC1_TRIM", 1500, 4], ["SERVO1_FUNCTION", 73, 2], ["SERVO3_FUNCTION", 74, 2], ["SERVO6_FUNCTION", 26, 2], ["RC_OVERRIDE_TIME", 1, 9], ["FS_ACTION", 2, 2], ["FS_TIMEOUT", 5, 9], ["MOT_PWM_TYPE", 0, 2], ["SYSID_MYGCS", 255, 4]];
  const byName = {};
  names.forEach(([name, value, type], index) => { byName[name] = { name, value, type, index }; });
  params = { byName, count: names.length, received: names.length, loading: false, updatedAt: Date.now() };
}

function scenario(name) {
  clearTimers();
  S = initial(); logs = []; trail = []; params = { byName: {}, count: 0, received: 0, loading: false, updatedAt: 0 };
  if (name === "idle") { log("info", "Ready. Connect to the Pixhawk to begin."); }
  if (["connected", "ready", "driving", "failsafe", "link-lost", "gps"].includes(name)) {
    log("info", "Serial port opened at 57600 baud. Listening for MAVLink.");
    setLinkUp(); seedParams();
    log("info", "Pixhawk heartbeat received (Surface boat)");
    log("pixhawk", "Pixhawk: ArduPilot Rover V4.5.7");
    log("pixhawk", "Pixhawk: PreArm: Hardware safety switch");
  }
  if (["ready", "driving", "failsafe", "link-lost", "gps"].includes(name)) plugController(true);
  if (["driving", "failsafe", "link-lost", "gps"].includes(name)) {
    addGps();
    push({ telemetry: { ...S.telemetry, armed: true }, sending: true, outputPhase: "sending", overridesSent: 4120, heartbeatsSent: 206, frames: 5200, bytesIn: 301000 });
    log("ack", "ACK arm/disarm: ACCEPTED");
    log("info", "Control output started: RC override at 20 Hz, GCS heartbeat at 1 Hz.");
  }
  if (name === "failsafe") { plugController(false); }
  if (name === "link-lost") { push({ linkPhase: "lost", lostSeconds: 7 }); log("error", "Pixhawk heartbeat lost (7 s)"); }
  if (name === "gps") { log("info", "GPS: 3D fix, 11 sats"); }
}

// ---- commands ------------------------------------------------------------------------------------
function handle(cmd) {
  commands.push(cmd);
  switch (cmd.name) {
    case "connect":
      if (S.connected || S.connecting) break;
      push({ connecting: true, linkPhase: "opening" }); log("info", "Opening serial port…");
      later(400, () => { setLinkUp(); push({ linkPhase: "waiting" }); log("info", "Serial port opened at 57600 baud. Listening for MAVLink."); });
      later(900, () => { push({ linkPhase: "heartbeat" }); log("info", "Pixhawk heartbeat received (Surface boat)"); seedParams(); });
      break;
    case "disconnect": {
      const fresh = initial();
      push({ ...fresh, controller: S.controller, baud: S.baud, motorSpan: S.motorSpan, motorReverse: S.motorReverse }); log("info", "Disconnected"); break;
    }
    case "arm":
      if (S.connected && S.telemetry.armed === false && !S.armPending) {
        push({ armPending: "arm" }); log("info", "Sent: set MANUAL mode + arm");
        later(600, () => { push({ armPending: false, telemetry: { ...S.telemetry, armed: true }, lastAck: { command: 400, result: 0, seq: ++ackSeq } }); log("ack", "ACK arm/disarm: ACCEPTED"); });
      }
      break;
    case "disarm":
      if (S.connected && S.telemetry.armed !== false && !S.armPending) {
        push({ armPending: "disarm" }); log("info", "Sent neutral RC override + disarm");
        later(500, () => { push({ armPending: false, telemetry: { ...S.telemetry, armed: false }, lastAck: { command: 400, result: 0, seq: ++ackSeq } }); log("ack", "ACK arm/disarm: ACCEPTED"); });
      }
      break;
    case "startOutput":
      if (S.connected && S.controller.connected && !S.sending) {
        push({ sending: true, outputPhase: "sending", overridesSent: 0, heartbeatsSent: 0, banner: null, controllerLost: false });
        log("info", "Control output started: RC override at 20 Hz, GCS heartbeat at 1 Hz.");
      } else log("warn", S.startBlockedReason ?? "Output already running");
      break;
    case "stopOutput":
      if (S.sending) { push({ sending: false, outputPhase: "stopped", pwm: { left: NEUTRAL, right: NEUTRAL, rudder: NEUTRAL } }); log("info", `Control output stopped: ${cmd.reason ?? "stopped"}`); later(3000, () => { if (S.outputPhase === "stopped") push({ outputPhase: "idle" }); }); }
      break;
    case "panic":
      if (S.sending) { push({ sending: false, outputPhase: "stopped", pwm: { left: NEUTRAL, right: NEUTRAL, rudder: NEUTRAL } }); later(3000, () => { if (S.outputPhase === "stopped") push({ outputPhase: "idle" }); }); }
      push({ telemetry: { ...S.telemetry, armed: S.connected ? false : S.telemetry.armed } });
      log("warn", "PANIC: neutral override sent, disarm requested");
      break;
    case "setBaud": push({ baud: String(cmd.baud) }); break;
    case "setMotorSpan": push({ motorSpan: Number(cmd.span) }); break;
    case "setMotorReverse": push({ motorReverse: { ...S.motorReverse, [cmd.motor]: !!cmd.reverse } }); break;
    case "clearTrail": trail = []; broadcast({ type: "trailClear" }); break;
    case "refreshParams":
      params = { byName: {}, count: 0, received: 0, loading: true, updatedAt: 0 }; broadcast({ type: "paramsClear", loading: true });
      later(500, () => { seedParams(); broadcast({ type: "params", items: Object.values(params.byName), count: params.count, loading: false }); });
      break;
    case "setParam": {
      // echo the new value like a Pixhawk's PARAM_VALUE does
      const old = params.byName[cmd.param];
      if (old) { params = { ...params, byName: { ...params.byName, [cmd.param]: { ...old, value: Number(cmd.value) } } }; broadcast({ type: "params", items: [params.byName[cmd.param]], count: params.count, loading: false }); }
      log("info", `Set ${cmd.param} = ${cmd.value}`); break;
    }
    case "commandLong":
      // Like the real daemon: DO_SET_SERVO (ESC calibration) is refused while the boat is armed or its state is unknown.
      if (Number(cmd.command) === 183 && S.telemetry.armed !== false) { log("error", "Refused set servo: the boat is armed or its armed state is unknown. Disarm first."); break; }
      push({ lastAck: { command: Number(cmd.command), result: 0, seq: ++ackSeq } }); log("info", `Sent command ${cmd.command}`); break;
  }
}

// ---- simulation tick (30 Hz) -----------------------------------------------------------------------
setInterval(() => {
  const t = (Date.now() - t0) / 1000;
  if (S.controller.connected) {
    const c = { ...S.controller, ly: 0.7 * Math.sin(t * 0.9), ry: 0.55 * Math.sin(t * 0.7 + 1), lx: 0, rx: 0, lt: Math.max(0, 0.4 * Math.sin(t * 0.5)), rt: Math.max(0, 0.4 * Math.sin(t * 0.5 + 3)), time: t * 1000 };
    S.controller = c;
    if (S.sending) { S.pwm = pwmFrom(c); S.overridesSent += 1; if (Math.round(t * 30) % 30 === 0) S.heartbeatsSent += 1; }
  }
  if (S.connected && S.linkPhase === "heartbeat") { S.frames += 3; S.bytesIn += 90; }
  if (S.connected && S.linkPhase === "lost") S.lostSeconds = Math.max(7, S.lostSeconds);
  S.startBlockedReason = !S.connected ? "Connect to the Pixhawk first" : !S.controller.connected ? "Press any button on the Xbox controller first" : null;
  if (!frozen) broadcast({ type: "state", ...wire() });
}, 33);

// ---- server --------------------------------------------------------------------------------------
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const parts = url.pathname.split("/").filter(Boolean);
  const reply = (body, type = "application/json") => { res.writeHead(200, { "content-type": type, "access-control-allow-origin": "*" }); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
  if (parts[0] === "commands") return reply(commands);
  if (parts[0] === "reset") { scenario("idle"); commands = []; return reply({ ok: true }); }
  if (parts[0] === "scenario" && parts[1]) { scenario(parts[1]); broadcast(hello()); return reply({ ok: true, scenario: parts[1] }); }
  if (parts[0] === "flag" && parts[1] === "controller") { plugController(parts[2] === "1"); return reply({ ok: true }); }
  if (parts[0] === "flag" && parts[1] === "freeze") { frozen = parts[2] === "1"; return reply({ ok: true, frozen }); }
  if (parts[0] === "flag" && parts[1] === "kick") { for (const c of clients) c.destroy(); clients.clear(); return reply({ ok: true }); }
  if (parts[0] === "flag" && parts[1] === "proto") { proto = parts[2] === "none" ? null : Number(parts[2]); broadcast(hello()); return reply({ ok: true, proto }); }
  if (parts[0] === "flag" && parts[1] === "gps") { addGps(); broadcast(hello()); return reply({ ok: true }); }
  reply("HAAV mission mock daemon (dev only)\n", "text/plain");
});
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  socket.write(["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${createHash("sha1").update(key + GUID).digest("base64")}`, "", ""].join("\r\n"));
  clients.add(socket);
  send(socket, hello());
  socket.on("data", chunk => parseFrames(socket, chunk, text => { try { handle(JSON.parse(text)); } catch { /* ignore junk */ } }));
  socket.on("close", () => clients.delete(socket));
  socket.on("error", () => clients.delete(socket));
});
scenario("idle");
server.listen(PORT, "127.0.0.1", () => console.log(`mock mission_daemon (DEV ONLY, no hardware) on ws://127.0.0.1:${PORT}`));
