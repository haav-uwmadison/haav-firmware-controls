// Tests for lib/mission-controller.ts through its public API, using the fake link, fake input, mock clock and
// in-memory storage from tests/helpers/fakes.ts. They pin today's behaviour of the run loop, arming, the
// failsafe table and telemetry handling.
//
// Known gaps: tests marked `todo` assert the SAFE behaviour that the engineering review (F8) found missing. They
// fail today by design and do not fail the suite; when the fix lands, delete the `todo` option. (F3, F4 and F5 were
// fixed by PR #14 and are covered by tests/mission-controller.test.ts.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAV_CMD, MSG } from "../lib/mavlink.ts";
import { HEARTBEAT_TIMEOUT_MS, MissionController } from "../lib/mission-controller.ts";
import type { SerialLink } from "../lib/serial-link.ts";
import { FakeInput, FakeLink, harness, MemoryStorage, RC_IGNORE, withHarness } from "./support/fakes.ts";
import { pixhawk } from "./support/pixhawk.ts";

const NEUTRAL = [1500, RC_IGNORE, 1500, RC_IGNORE, RC_IGNORE, 1500, RC_IGNORE, RC_IGNORE];
const lastOverride = (h: ReturnType<typeof harness>) => h.link.overrides().at(-1);
const logTexts = (h: ReturnType<typeof harness>) => h.state.logs.map(l => l.text);
const hasLog = (h: ReturnType<typeof harness>, pattern: RegExp) => logTexts(h).some(t => pattern.test(t));

// ---- connect and link phases ----------------------------------------------------------------------

test("connect without Web Serial reports failure and does not open anything", withHarness(async h => {
  const unavailable = new MissionController({ input: new FakeInput(), storage: null, serialAvailable: () => false });
  await unavailable.connect();
  assert.equal(unavailable.getState().linkPhase, "failed");
  assert.equal(unavailable.getState().connected, false);
  assert.match(unavailable.getState().logs.at(-1)!.text, /Web Serial is unavailable/);
  assert.equal(h.links.length, 0);
}));

test("connect failure (user cancelled the port picker) is logged and leaves the link closed", async () => {
  const h = harness({ createLink: events => { const l = new FakeLink(events); l.connectError = new Error("No port selected by the user."); return l as unknown as SerialLink; } });
  try {
    await h.mission.connect();
    assert.equal(h.state.connected, false);
    assert.equal(h.state.connecting, false);
    assert.equal(h.state.linkPhase, "failed");
    assert.ok(hasLog(h, /Connect failed: No port selected by the user/));
    assert.equal(h.state.logs.at(-1)!.kind, "error");
  } finally { h.stop(); }
});

test("connect opens the port at the chosen baud and waits for a heartbeat", withHarness(async h => {
  h.mission.setBaud("115200");
  await h.mission.connect();
  assert.equal(h.link.baud, 115200);
  assert.equal(h.state.connected, true);
  assert.equal(h.state.linkPhase, "waiting");
  assert.match(h.state.portLabel, /Pixhawk .* 115200/);
  assert.ok(hasLog(h, /Serial port opened at 115200 baud/));
  h.mission.setBaud("57600");                               // locked while connected
  assert.equal(h.state.baud, "115200");
}));

test("a second connect while connected does nothing", withHarness(async h => {
  await h.mission.connect();
  await h.mission.connect();
  assert.equal(h.links.length, 1);
}));

test("link phase: silent port becomes 'no-data' after 3 s, bytes without frames becomes 'no-frames'", withHarness(async h => {
  await h.mission.connect();
  await h.advance(2000);
  assert.equal(h.state.linkPhase, "waiting");
  await h.advance(1500);
  assert.equal(h.state.linkPhase, "no-data");
  h.link.receive(Uint8Array.of(1, 2, 3, 4));
  await h.advance(600);
  assert.equal(h.state.bytesIn, 4);
  assert.equal(h.state.linkPhase, "no-frames");
  assert.ok(hasLog(h, /First bytes from the port \(4\)/));
}));

test("first heartbeat: telemetry decoded, link phase 'heartbeat', streams and parameters requested", withHarness(async h => {
  await h.mission.connect();
  h.link.receive(pixhawk.heartbeat({ armed: false, customMode: 4 }));
  await h.advance(600);
  assert.equal(h.state.linkPhase, "heartbeat");
  assert.deepEqual({ vehicle: h.state.telemetry.vehicle, mode: h.state.telemetry.mode, armed: h.state.telemetry.armed }, { vehicle: "Surface boat", mode: "LOITER", armed: false });
  const intervals = h.link.commands().filter(c => c.command === MAV_CMD.SET_MESSAGE_INTERVAL);
  assert.deepEqual(intervals.map(c => [c.params[0], c.params[1]]), [[MSG.ATTITUDE, 100000], [MSG.GLOBAL_POSITION_INT, 200000], [MSG.GPS_RAW_INT, 500000], [MSG.SYS_STATUS, 500000]]);
  assert.equal(h.link.count(MSG.PARAM_REQUEST_LIST), 1);
  assert.equal(h.state.params.loading, true);
  h.link.receive(pixhawk.heartbeat());                       // a second heartbeat does not re-request
  await h.advance(100);
  assert.equal(h.link.count(MSG.PARAM_REQUEST_LIST), 1);
}));

test("heartbeat lost for more than 3 s: phase 'lost' with the age, then recovers when it returns", withHarness(async h => {
  await h.connectAndHeartbeat();
  await h.advance(HEARTBEAT_TIMEOUT_MS + 1500);
  assert.equal(h.state.linkPhase, "lost");
  assert.ok(h.state.lostSeconds >= 4);
  assert.ok(hasLog(h, /Heartbeat lost/));
  h.link.receive(pixhawk.heartbeat());
  await h.advance(600);
  assert.equal(h.state.linkPhase, "heartbeat");
  assert.ok(hasLog(h, /Heartbeat back after/));
}));

test("user disconnect: neutral stop, link closed, phase 'disconnected'", withHarness(async h => {
  await h.ready();
  await h.mission.disconnect();
  assert.equal(h.state.connected, false);
  assert.equal(h.state.linkPhase, "disconnected");
  assert.ok(hasLog(h, /^Disconnected$/));
}));

test("cable pulled: phase 'port-lost' and an error log with the reason", withHarness(async h => {
  await h.ready();
  h.link.drop("device unplugged");
  assert.equal(h.state.connected, false);
  assert.equal(h.state.linkPhase, "port-lost");
  assert.ok(hasLog(h, /Serial link lost: device unplugged/));
  assert.equal(h.state.logs.at(-1)!.kind, "error");
}));

test("dispose stops every timer, unsubscribes from the input and closes the link", withHarness(async h => {
  await h.ready();
  assert.equal(h.input.listenerCount, 1);
  const before = h.link.writes.length;
  h.mission.dispose();
  assert.equal(h.input.listenerCount, 0);
  await h.advance(1000);
  assert.equal(h.link.writes.length, before, "nothing is written after dispose");
  assert.equal(h.link.connected, false);
  h.mission.dispose();                                      // second dispose is a no-op
}));

// ---- starting output ------------------------------------------------------------------------------

test("startOutput is refused without a link, and without a controller, with a log line saying why", withHarness(async h => {
  h.mission.startOutput();
  assert.equal(h.state.sending, false);
  assert.ok(hasLog(h, /Connect to the Pixhawk before enabling/));
  await h.connectAndHeartbeat();
  h.mission.startOutput();
  assert.equal(h.state.sending, false);
  assert.ok(hasLog(h, /Controller not detected/));
}));

test("startBlockedReason follows link and controller state", withHarness(async h => {
  assert.equal(h.state.startBlockedReason, "Connect to the Pixhawk first");
  await h.connectAndHeartbeat();
  assert.equal(h.state.startBlockedReason, "Press any button on the Xbox controller first");
  h.input.plug();
  assert.equal(h.state.startBlockedReason, "Center the sticks and release the triggers first", "until the sticks have rested for 300 ms");
  await h.advance(400);
  assert.equal(h.state.startBlockedReason, null);
  h.input.unplug();
  assert.equal(h.state.startBlockedReason, "Press any button on the Xbox controller first");
}));

test("startOutput begins sending, clears the banner, and a second call changes nothing", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  assert.deepEqual({ sending: h.state.sending, phase: h.state.outputPhase, controllerLost: h.state.controllerLost, banner: h.state.banner }, { sending: true, phase: "sending", controllerLost: false, banner: null });
  assert.ok(hasLog(h, /Control output started: RC override at 20 Hz/));
  const logs = h.state.logs.length;
  h.mission.startOutput();
  assert.equal(h.state.logs.length, logs);
}));

// ---- the control loop -----------------------------------------------------------------------------

test("run loop: 20 override frames per second and one GCS heartbeat per second", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  await h.advance(1000);
  assert.equal(h.state.overridesSent, 20);
  assert.equal(h.link.overrides(h.link.takeNew()).length, 20);
  assert.equal(h.state.heartbeatsSent, 1);
  await h.advance(1000);
  assert.equal(h.state.overridesSent, 40);
  assert.equal(h.state.heartbeatsSent, 2);
  assert.equal(h.link.count(MSG.HEARTBEAT, h.link.takeNew()), 1, "one more heartbeat in the second second");
}));

test("run loop: sticks map to RC1/RC3, triggers to RC6, with the default ±250 µs motor limit", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  h.input.set({ ly: 1, ry: -1, rt: 1, lt: 0 });
  await h.advance(100);
  assert.deepEqual(lastOverride(h), [1750, RC_IGNORE, 1250, RC_IGNORE, RC_IGNORE, 2000, RC_IGNORE, RC_IGNORE]);
  assert.deepEqual(h.state.pwm, { left: 1750, right: 1250, rudder: 2000 });
  h.input.set({ ly: 0.05, ry: 0, rt: 0, lt: 1 });
  await h.advance(100);
  assert.deepEqual(lastOverride(h), [1500, RC_IGNORE, 1500, RC_IGNORE, RC_IGNORE, 1000, RC_IGNORE, RC_IGNORE]);   // inside the deadzone = neutral
}));

test("motor span and reverse apply on the next tick, are clamped, and are saved to storage", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  h.input.set({ ly: 1, ry: 1 });
  h.mission.setMotorSpan(500);
  await h.advance(100);
  assert.deepEqual(lastOverride(h)!.filter((_, i) => i === 0 || i === 2), [2000, 2000]);
  h.mission.setMotorSpan(100);
  await h.advance(100);
  assert.deepEqual(lastOverride(h)!.filter((_, i) => i === 0 || i === 2), [1600, 1600]);
  h.mission.setMotorSpan(9999);
  assert.equal(h.state.motorSpan, 500);
  h.mission.setMotorSpan(-5);
  assert.equal(h.state.motorSpan, 0);
  assert.equal(h.storage.getItem("mission.motorSpan"), "0");
  h.mission.setMotorSpan(250);
  h.mission.setMotorReverse("left", true);
  await h.advance(600);                                      // the flipped direction is a reversal: held at neutral for 500 ms first
  assert.equal(lastOverride(h)![0], 1250);
  assert.equal(lastOverride(h)![2], 1750);
  assert.deepEqual(JSON.parse(h.storage.getItem("mission.motorReverse")!), { left: true, right: false });
}));

test("saved motor span and reverse flags are restored by start()", async () => {
  const storage = new MemoryStorage();
  storage.setItem("mission.motorSpan", "300");
  storage.setItem("mission.motorReverse", JSON.stringify({ left: false, right: true }));
  const h = harness({ storage });
  try {
    assert.equal(h.state.motorSpan, 300);
    assert.deepEqual(h.state.motorReverse, { left: false, right: true });
  } finally { h.stop(); }
  const garbage = new MemoryStorage();
  garbage.setItem("mission.motorSpan", "banana");
  garbage.setItem("mission.motorReverse", "{not json");
  const g = harness({ storage: garbage });
  try { assert.equal(g.state.motorSpan, 250); } finally { g.stop(); }
});

test("reversing a stick holds that motor at neutral for 500 ms before the thruster reverses", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  h.input.set({ ly: 1 });
  await h.advance(200);
  assert.equal(lastOverride(h)![0], 1750);
  h.input.set({ ly: -1 });
  await h.advance(100);
  assert.equal(lastOverride(h)![0], 1500, "reversal is held at neutral");
  await h.advance(300);
  assert.equal(lastOverride(h)![0], 1500, "still held 400 ms in");
  await h.advance(300);
  assert.equal(lastOverride(h)![0], 1250, "released after 500 ms");
}));

test("stopOutput (O key): one neutral frame, output phase 'stopped' then back to 'idle' after 3 s; the boat stays armed", withHarness(async h => {
  await h.ready({ armed: true });
  h.mission.startOutput();
  h.input.set({ ly: 1 });
  await h.advance(200);
  h.link.takeNew();
  h.mission.handleShortcut("o");
  await h.advance(10);
  const frames = h.link.takeNew();
  assert.deepEqual(h.link.overrides(frames), [NEUTRAL]);
  assert.equal(h.link.commands(frames).length, 0, "no disarm command: output stops, the boat stays armed");
  assert.deepEqual({ sending: h.state.sending, phase: h.state.outputPhase, pwm: h.state.pwm }, { sending: false, phase: "stopped", pwm: { left: 1500, right: 1500, rudder: 1500 } });
  await h.advance(3100);
  assert.equal(h.state.outputPhase, "idle");
  await h.advance(500);
  assert.equal(h.link.overrides(h.link.takeNew()).filter(o => o[0] !== RC_IGNORE).length, 0, "no more motor overrides after stop");
}));

test("stopOutput when not sending does nothing", withHarness(async h => {
  await h.ready();
  const before = h.link.writes.length;
  await h.mission.stopOutput("test");
  assert.equal(h.link.writes.length, before);
}));

// ---- failsafes ------------------------------------------------------------------------------------

test("controller lost while sending: neutral override, then disarm, banner and error state", withHarness(async h => {
  await h.ready({ armed: true });
  h.mission.startOutput();
  h.input.set({ ly: 1, ry: 1 });
  await h.advance(200);
  h.link.takeNew();
  h.input.unplug();
  await h.advance(100);
  const frames = h.link.takeNew();
  assert.deepEqual(h.link.overrides(frames)[0], NEUTRAL, "first frame after the loss is neutral");
  assert.deepEqual(h.link.commands(frames).map(c => [c.command, c.params[0]]), [[MAV_CMD.COMPONENT_ARM_DISARM, 0]], "and a disarm follows");
  assert.deepEqual({ sending: h.state.sending, controllerLost: h.state.controllerLost, phase: h.state.outputPhase }, { sending: false, controllerLost: true, phase: "stopped" });
  assert.match(h.state.banner!, /Controller lost: outputs set to neutral and disarm sent/);
  assert.equal(h.state.armPending, "disarm");
  assert.equal(h.link.overrides(h.link.takeNew()).length, 0, "the stream has stopped");
  h.input.plug();                                              // plugging back in clears the lost flag but does not restart output
  assert.equal(h.state.controllerLost, false);
  assert.equal(h.state.sending, false);
}));

test("serial link closes while sending: output stops without writing to the dead port", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  await h.advance(200);
  const writes = h.link.writes.length;
  h.link.drop("device unplugged");
  await h.advance(300);
  assert.equal(h.state.sending, false);
  assert.equal(h.state.outputPhase, "stopped");
  assert.equal(h.link.writes.length, writes);
  assert.ok(hasLog(h, /Control output stopped: serial link lost/));
}));

test("write error while sending: output stops in the 'error' phase with a banner, no further writes", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  await h.advance(100);
  h.link.writeMode = new Error("EIO");
  await h.advance(100);
  assert.equal(h.state.sending, false);
  assert.equal(h.state.outputPhase, "error");
  assert.match(h.state.banner!, /Serial write failed: output stopped/);
  assert.ok(hasLog(h, /Write failed: Error: EIO/));
  h.link.writeMode = "ok";
  h.link.takeNew();
  await h.advance(300);
  assert.equal(h.link.overrides(h.link.takeNew()).filter(o => o[0] !== RC_IGNORE).length, 0, "no motor frames after the error");
}));

test("a failing neutral write on stop is logged, not thrown", withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  await h.advance(100);
  h.link.writeMode = new Error("EIO");
  await h.mission.stopOutput("test stop", { disarm: true });
  assert.ok(hasLog(h, /Neutral\/disarm on stop failed/));
}));

// Review F8: the page keeps saying "Sending" when nothing can leave or the Pixhawk went quiet.
test("KNOWN GAP F8: output stops when the Pixhawk heartbeat is lost", { todo: "F8: heartbeat loss only changes the link badge; output continues" }, withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  await h.advance(HEARTBEAT_TIMEOUT_MS + 1500);
  assert.equal(h.state.sending, false);
}));

test("KNOWN GAP F8: a serial write that never completes is noticed and output is stopped", { todo: "F8: a hung write leaves the UI at 'Sending' with nothing leaving" }, withHarness(async h => {
  await h.ready();
  h.mission.startOutput();
  await h.advance(100);
  h.link.writeMode = "hang";
  await h.advance(2000);
  assert.equal(h.state.sending, false);
}));

// ---- arming ---------------------------------------------------------------------------------------

test("arm sends MANUAL mode then arm, and waits for the ACK", withHarness(async h => {
  await h.ready();
  await h.mission.arm();
  const cmds = h.link.commands();
  assert.deepEqual(cmds.slice(-2).map(c => [c.command, c.params[0], c.params[1]]), [[MAV_CMD.DO_SET_MODE, 1, 0], [MAV_CMD.COMPONENT_ARM_DISARM, 1, 0]]);
  assert.equal(h.state.armPending, "arm");
  h.link.receive(pixhawk.commandAck(MAV_CMD.COMPONENT_ARM_DISARM, 0), pixhawk.heartbeat({ armed: true }));
  await h.advance(10);
  assert.equal(h.state.armPending, false);
  assert.equal(h.state.telemetry.armed, true);
  assert.deepEqual({ command: h.state.lastAck!.command, result: h.state.lastAck!.result }, { command: 400, result: 0 });
}));

test("arm with no ACK: the pending state clears after 2 s with a warning", withHarness(async h => {
  await h.ready();
  await h.mission.arm();
  await h.advance(1900);
  assert.equal(h.state.armPending, "arm");
  await h.advance(200);
  assert.equal(h.state.armPending, false);
  assert.ok(hasLog(h, /No ACK for arm within 2 s/));
}));

test("arm write failure is logged and does not leave a pending state", withHarness(async h => {
  await h.ready();
  h.link.writeMode = new Error("EIO");
  await h.mission.arm();
  assert.equal(h.state.armPending, false);
  assert.ok(hasLog(h, /Arm failed/));
}));

test("disarm sends a neutral override first, then the disarm command; sending stops", withHarness(async h => {
  await h.ready({ armed: true });
  h.mission.startOutput();
  await h.advance(100);
  h.link.takeNew();
  await h.mission.disarm();
  const frames = h.link.takeNew();
  assert.deepEqual(h.link.overrides(frames), [NEUTRAL]);
  assert.deepEqual(h.link.commands(frames).map(c => [c.command, c.params[0]]), [[MAV_CMD.COMPONENT_ARM_DISARM, 0]]);
  assert.equal(h.state.sending, false);
  assert.equal(h.state.armPending, "disarm");
  const order = frames.map(f => f.id);
  assert.ok(order.indexOf(MSG.RC_CHANNELS_OVERRIDE) < order.indexOf(MSG.COMMAND_LONG), "neutral goes out before the disarm");
}));

test("panic (Esc) with no link does nothing", withHarness(async h => {
  h.mission.panic();
  h.mission.handleShortcut("Escape");
  await h.advance(10);
  assert.equal(h.links.length, 0);
}));

test("panic (Esc) while idle but linked disarms; while sending it stops, sends neutral, then disarms", withHarness(async h => {
  await h.ready({ armed: true });
  h.mission.panic();
  await h.advance(10);
  assert.deepEqual(h.link.commands(h.link.takeNew()).map(c => [c.command, c.params[0]]), [[MAV_CMD.COMPONENT_ARM_DISARM, 0]]);
  await h.advance(2100);                                       // let the ACK wait expire
  h.mission.startOutput();
  h.input.set({ ly: 1 });
  await h.advance(100);
  h.link.takeNew();
  h.mission.handleShortcut("Escape");
  await h.advance(10);
  const frames = h.link.takeNew();
  const overrides = h.link.overrides(frames);
  assert.ok(overrides.length >= 1 && overrides.every(o => o.join() === NEUTRAL.join()), "only neutral frames go out (stop and disarm each send one)");
  assert.deepEqual(h.link.commands(frames).map(c => [c.command, c.params[0]]), [[MAV_CMD.COMPONENT_ARM_DISARM, 0]]);
  assert.equal(h.state.sending, false);
}));

// ---- keyboard shortcuts ---------------------------------------------------------------------------

test("shortcut a: arms only when the Pixhawk reports disarmed and no arm/disarm is pending", withHarness(async h => {
  h.mission.handleShortcut("a");                               // not connected
  await h.mission.connect();
  h.mission.handleShortcut("a");                               // armed state unknown (no heartbeat)
  await h.advance(10);
  assert.equal(h.link.commands().length, 0);
  h.link.receive(pixhawk.heartbeat({ armed: false }));
  await h.advance(10);
  h.link.takeNew();
  h.mission.handleShortcut("A");
  await h.advance(10);
  assert.equal(h.link.commands(h.link.takeNew()).filter(c => c.command === MAV_CMD.COMPONENT_ARM_DISARM).length, 1);
  h.mission.handleShortcut("a");                               // pending: ignored
  await h.advance(10);
  assert.equal(h.link.commands(h.link.takeNew()).length, 0);
}));

test("shortcut b: disarms whenever the boat is not known to be disarmed, unless one is pending", withHarness(async h => {
  await h.ready({ armed: true });
  h.mission.handleShortcut("b");
  await h.advance(10);
  assert.equal(h.link.commands(h.link.takeNew()).filter(c => c.command === MAV_CMD.COMPONENT_ARM_DISARM && c.params[0] === 0).length, 1);
  h.mission.handleShortcut("b");
  await h.advance(10);
  assert.equal(h.link.commands(h.link.takeNew()).length, 0);
}));

test("shortcut l toggles the link, o toggles output, unknown keys do nothing", withHarness(async h => {
  h.mission.handleShortcut("l");
  await h.advance(10);
  assert.equal(h.state.connected, true);
  h.link.receive(pixhawk.heartbeat());
  h.input.plug();
  await h.advance(400);
  h.mission.handleShortcut("o");
  assert.equal(h.state.sending, true);
  h.mission.handleShortcut("o");
  await h.advance(10);
  assert.equal(h.state.sending, false);
  h.mission.handleShortcut("z");
  h.mission.handleShortcut("l");
  await h.advance(10);
  assert.equal(h.state.connected, false);
}));

test("controller buttons do nothing while an arm/disarm is pending or the link is down", withHarness(async h => {
  h.input.plug();
  h.input.set({ a: true });                                    // link down
  h.input.set({ a: false });
  assert.equal(h.links.length, 0);
  await h.ready();
  await h.mission.arm();                                       // pending
  h.link.takeNew();
  h.input.set({ b: true });
  await h.advance(10);
  assert.equal(h.link.commands(h.link.takeNew()).length, 0);
}));

test("input from a controller that was never connected is ignored", withHarness(async h => {
  h.input.set({ connected: false, ly: 1 });
  assert.equal(h.state.controller.connected, false);
  assert.equal(h.state.controller.ly, 0);
}));

// ---- idle rudder hold -----------------------------------------------------------------------------

test("while linked, disarmed and idle the rudder alone is held at centre every 50 ms", withHarness(async h => {
  await h.ready();
  await h.advance(500);
  const overrides = h.link.overrides(h.link.takeNew());
  assert.ok(overrides.length >= 9 && overrides.length <= 11, `${overrides.length} frames`);
  for (const o of overrides) assert.deepEqual(o, [RC_IGNORE, RC_IGNORE, RC_IGNORE, RC_IGNORE, RC_IGNORE, 1500, RC_IGNORE, RC_IGNORE]);
}));

test("no idle rudder hold when armed, when the arm state is unknown, while sending, or after the heartbeat is stale", withHarness(async h => {
  await h.mission.connect();
  await h.advance(300);
  assert.equal(h.link.overrides().length, 0, "no heartbeat yet");
  h.link.receive(pixhawk.heartbeat({ armed: true }));
  await h.advance(300);
  assert.equal(h.link.overrides().length, 0, "armed");
  h.link.receive(pixhawk.heartbeat({ armed: false }));
  await h.advance(100);
  h.link.takeNew();
  await h.advance(HEARTBEAT_TIMEOUT_MS + 500);
  const stale = h.link.overrides(h.link.takeNew());
  const last = stale.length;
  await h.advance(500);
  assert.equal(h.link.overrides(h.link.takeNew()).length, 0, `still holding after the heartbeat went stale (had ${last})`);
}));

// ---- telemetry ------------------------------------------------------------------------------------

test("telemetry: battery, GPS label, speed and heading, attitude and PFD numbers", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.receive(
    pixhawk.sysStatus(12600, 87), pixhawk.gpsRaw(3, 11, 43.0766, -89.4125),
    pixhawk.globalPosition(43.0766, -89.4125, { vxCms: 300, vyCms: 400, headingCdeg: 9000 }),
    pixhawk.attitude(Math.PI / 6, 0, Math.PI / 2, 0.1),
  );
  await h.advance(10);
  const t = h.state.telemetry;
  assert.equal(t.battery, "12.60 V · 87%");
  assert.equal(t.gps, "Fix 3 · 11 sats");
  assert.equal(t.speed, "9.7 kn");                              // 5 m/s
  assert.equal(t.heading, "90°");
  assert.ok(Math.abs(h.state.pfd.rollDeg! - 30) < 1e-3);
  assert.ok(Math.abs(h.state.pfd.headingDeg! - 90) < 1e-3, "ATTITUDE yaw becomes the heading source");
  assert.equal(h.state.pfd.speedMps, 5);
  assert.deepEqual(h.state.position && { lat: h.state.position.lat, lon: h.state.position.lon, fixType: h.state.position.fixType, satellites: h.state.position.satellites }, { lat: 43.0766, lon: -89.4125, fixType: 3, satellites: 11 });
}));

test("telemetry: unknown battery voltage shows n/a, and a weak GPS fix is labelled 'No 3D fix'", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.receive(pixhawk.sysStatus(65535, -1), pixhawk.gpsRaw(1, 3));
  await h.advance(10);
  assert.equal(h.state.telemetry.battery, "n/a");
  assert.equal(h.state.telemetry.gps, "No 3D fix · 3 sats");
}));

test("frames from other systems are counted but do not change telemetry", withHarness(async h => {
  await h.connectAndHeartbeat();
  const { MavlinkEncoder } = await import("../lib/mavlink.ts");
  const other = new MavlinkEncoder(2, 1).encode(MSG.HEARTBEAT, Uint8Array.of(0, 0, 0, 0, 6, 8, 128, 4, 3));
  const frames = h.state.frames;
  h.link.receive(other);
  await h.advance(10);
  assert.equal(h.state.frames, frames + 1);
  assert.equal(h.state.telemetry.armed, false);
}));

test("trail: first position starts it, small moves within 2 s are skipped, 1 m moves and 2 s gaps add points, clearTrail empties it", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.receive(pixhawk.globalPosition(43.0, -89.0));
  await h.advance(10);
  assert.equal(h.state.trail.length, 1);
  h.link.receive(pixhawk.globalPosition(43.0000001, -89.0));  // about 1 cm
  await h.advance(100);
  assert.equal(h.state.trail.length, 1);
  h.link.receive(pixhawk.globalPosition(43.00002, -89.0));    // about 2 m
  await h.advance(10);
  assert.equal(h.state.trail.length, 2);
  await h.advance(2100);
  h.link.receive(pixhawk.globalPosition(43.00002, -89.0));    // not moved, but 2 s passed
  await h.advance(10);
  assert.equal(h.state.trail.length, 3);
  h.link.receive(pixhawk.globalPosition(0, 0));               // 0,0 means no position yet: ignored
  await h.advance(10);
  assert.equal(h.state.trail.length, 3);
  h.mission.clearTrail();
  assert.deepEqual(h.state.trail, []);
}));

test("STATUSTEXT severities map to log kinds; ACKs log accepted as 'ack' and failures as 'error'; interval ACKs are quiet", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.receive(pixhawk.statusText(2, "Critical thing"), pixhawk.statusText(4, "Careful"), pixhawk.statusText(6, "Hello"));
  h.link.receive(pixhawk.commandAck(MAV_CMD.COMPONENT_ARM_DISARM, 0), pixhawk.commandAck(MAV_CMD.DO_SET_MODE, 4), pixhawk.commandAck(MAV_CMD.SET_MESSAGE_INTERVAL, 0));
  await h.advance(10);
  const kinds = Object.fromEntries(h.state.logs.map(l => [l.text, l.kind]));
  assert.equal(kinds["Pixhawk: Critical thing"], "error");
  assert.equal(kinds["Pixhawk: Careful"], "warn");
  assert.equal(kinds["Pixhawk: Hello"], "pixhawk");
  assert.equal(kinds["ACK arm/disarm: ACCEPTED"], "ack");
  assert.equal(kinds["ACK set mode: FAILED"], "error");
  assert.ok(!logTexts(h).some(t => /message interval/.test(t) && /^ACK/.test(t)));
  assert.equal(h.state.lastAck!.seq, 3, "every ACK, quiet or not, bumps the sequence");
}));

test("garbage between frames is counted as bad CRC and does not stop decoding", withHarness(async h => {
  await h.connectAndHeartbeat();
  const bad = pixhawk.sysStatus(12000, 50).slice();
  bad[14] ^= 0xff;
  h.link.receive(bad, pixhawk.sysStatus(12600, 87));
  await h.advance(10);
  assert.ok(h.state.badCrc >= 1);
  assert.equal(h.state.telemetry.battery, "12.60 V · 87%");
}));

test("recoverable read errors are counted, and logged only once per error name", withHarness(async h => {
  await h.mission.connect();
  h.link.events.recovered("BreakError", "break received");
  h.link.events.recovered("BreakError", "break received");
  h.link.events.recovered("ParityError", "parity");
  assert.equal(h.state.recovered, 3);
  assert.equal(logTexts(h).filter(t => /Read error/.test(t)).length, 2);
}));

// ---- parameters -----------------------------------------------------------------------------------

test("parameters: values are batched into the table and 'loaded' is logged once all have arrived", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.receive(pixhawk.paramValue("FS_ACTION", 2, { type: 2, count: 3, index: 0 }), pixhawk.paramValue("FS_TIMEOUT", 1.5, { count: 3, index: 1 }));
  assert.equal(h.state.params.received, 0, "not flushed yet: updates are batched");
  await h.advance(150);
  assert.equal(h.state.params.received, 2);
  assert.equal(h.state.params.loading, true);
  h.link.receive(pixhawk.paramValue("RC_OVERRIDE_TIME", 1, { count: 3, index: 2 }));
  await h.advance(150);
  assert.deepEqual({ received: h.state.params.received, count: h.state.params.count, loading: h.state.params.loading }, { received: 3, count: 3, loading: false });
  assert.equal(h.state.params.byName["FS_TIMEOUT"].value, 1.5);
  assert.ok(hasLog(h, /3 parameters loaded/));
}));

test("parameter watchdog: asks again for the list if nothing arrives, then for missing indexes, then gives up after 6 tries", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.takeNew();
  await h.advance(2000);
  assert.equal(h.link.count(MSG.PARAM_REQUEST_LIST, h.link.takeNew()), 1, "nothing arrived: list requested again");
  h.link.receive(pixhawk.paramValue("A", 1, { count: 5, index: 0 }), pixhawk.paramValue("C", 3, { count: 5, index: 2 }));
  await h.advance(150);
  h.link.takeNew();
  await h.advance(2100);                                       // 1.5 s of silence, then the next 0.5 s watchdog tick
  const reads = h.link.takeNew().filter(f => f.id === MSG.PARAM_REQUEST_READ).map(f => new DataView(f.payload.buffer, f.payload.byteOffset).getInt16(0, true));
  assert.deepEqual(reads, [1, 3, 4], "the gaps are requested by index");
  await h.advance(10_000);
  assert.equal(h.state.params.loading, false);
  assert.ok(hasLog(h, /3 parameters never arrived; press Refresh/));
}));

test("setParam sends PARAM_SET using the type from the table (REAL32 when unknown); sendCommand logs what it sent", withHarness(async h => {
  await h.connectAndHeartbeat();
  h.link.receive(pixhawk.paramValue("FS_ACTION", 2, { type: 2, count: 1, index: 0 }));
  await h.advance(150);
  h.link.takeNew();
  await h.mission.setParam("FS_ACTION", 1);
  await h.mission.setParam("NEW_PARAM", 7);
  const sets = h.link.takeNew().filter(f => f.id === MSG.PARAM_SET).map(f => { const p = new Uint8Array(23); p.set(f.payload); return { name: new TextDecoder().decode(p.subarray(6, 22)).replace(/\0+$/, ""), value: new DataView(p.buffer).getFloat32(0, true), type: p[22] }; });
  assert.deepEqual(sets, [{ name: "FS_ACTION", value: 1, type: 2 }, { name: "NEW_PARAM", value: 7, type: 9 }]);
  await h.mission.sendCommand(MAV_CMD.DO_SET_SERVO, [1, 1500]);
  assert.deepEqual(h.link.commands(h.link.takeNew()).map(c => [c.command, c.params[0], c.params[1]]), [[MAV_CMD.DO_SET_SERVO, 1, 1500]]);
  assert.ok(hasLog(h, /Sent set servo \(1, 1500\)/));
}));

test("refreshParams while disconnected does nothing; failures to write are logged", withHarness(async h => {
  await h.mission.refreshParams();
  assert.equal(h.state.params.loading, false);
  await h.connectAndHeartbeat();
  h.link.writeMode = new Error("EIO");
  await h.mission.refreshParams();
  assert.equal(h.state.params.loading, false);
  assert.ok(hasLog(h, /Parameter request failed/));
}));

test("commands that need the link fail cleanly and are logged when it is closed", withHarness(async h => {
  await h.mission.setParam("FS_ACTION", 1);
  await h.mission.sendCommand(MAV_CMD.DO_SET_SERVO, [1, 1500]);
  await h.mission.arm();
  await h.mission.disarm();
  assert.ok(hasLog(h, /Set FS_ACTION failed/));
  assert.ok(hasLog(h, /Refused set servo/), "armed state unknown, so a raw servo command is refused before it reaches the link");
  assert.ok(hasLog(h, /Arm failed/));
  assert.ok(hasLog(h, /Disarm failed/));
}));
