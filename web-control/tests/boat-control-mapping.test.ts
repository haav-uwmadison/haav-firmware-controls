// Characterization tests for lib/boat-control.ts: the controller -> PWM mapping and the reverse pause.
// Every constant here is a safety value (it decides what the thrusters do), so a changed expectation
// should be a deliberate decision, not a side effect. The same maths lives in daemon/src/core/boat_control.cpp.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyDeadzone, applyMotorReverse, commandToPwm, controllerToCommand, DEADZONE, DEFAULT_MOTOR_SPAN, MAX_MOTOR_SPAN, neutralCommand, PWM_NEUTRAL,
  pwmToChannels, ReversePause, REVERSE_PAUSE_MS, rudderNeutralChannels, toPwm,
} from "../lib/boat-control.ts";
import { noController, type ControllerState } from "../lib/gamepad.ts";
import { RC_CHANNEL_IGNORE } from "../lib/mavlink.ts";

const pad = (patch: Partial<ControllerState>): ControllerState => ({ ...noController, connected: true, ...patch });
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);

test("deadzone: inside it the stick is zero, outside it ramps from zero at the edge to one at full", () => {
  assert.equal(applyDeadzone(0), 0);
  assert.equal(applyDeadzone(DEADZONE - 0.001), 0);
  assert.equal(applyDeadzone(-(DEADZONE - 0.001)), 0);
  near(applyDeadzone(DEADZONE), 0);            // edge: no jump to 10%
  near(applyDeadzone(1), 1);
  near(applyDeadzone(-1), -1);
  near(applyDeadzone(0.55), 0.5);              // (0.55 - 0.1) / 0.9
  near(applyDeadzone(-0.55), -0.5);            // symmetric
});

test("controllerToCommand: sticks drive the motors, triggers drive the rudder, a disconnected pad is neutral", () => {
  assert.deepEqual(controllerToCommand(noController), neutralCommand);
  assert.deepEqual(controllerToCommand(pad({ ly: 1, ry: 1 })), { left: 1, right: 1, rudder: 0 });
  assert.deepEqual(controllerToCommand(pad({ ly: -1, ry: 0.05 })), { left: -1, right: 0, rudder: 0 });
  assert.equal(controllerToCommand(pad({ rt: 1, lt: 0 })).rudder, 1);          // right trigger = rudder positive
  assert.equal(controllerToCommand(pad({ rt: 0, lt: 1 })).rudder, -1);
  assert.equal(controllerToCommand(pad({ rt: 0.5, lt: 0.5 })).rudder, 0);
  assert.equal(controllerToCommand(pad({ rt: 1, lt: -1 })).rudder, 1);         // clamped, never beyond range
  // a disconnected pad is neutral even when its last values are still set
  assert.deepEqual(controllerToCommand({ ...pad({ ly: 1, ry: 1, rt: 1 }), connected: false }), neutralCommand);
});

test("applyMotorReverse flips only the motors that are marked, never the rudder", () => {
  const c = { left: 0.5, right: -0.25, rudder: 0.75 };
  assert.deepEqual(applyMotorReverse(c, { left: false, right: false }), c);
  assert.deepEqual(applyMotorReverse(c, { left: true, right: false }), { left: -0.5, right: -0.25, rudder: 0.75 });
  assert.deepEqual(applyMotorReverse(c, { left: false, right: true }), { left: 0.5, right: 0.25, rudder: 0.75 });
  assert.deepEqual(applyMotorReverse(c, { left: true, right: true }), { left: -0.5, right: 0.25, rudder: 0.75 });
});

test("toPwm rounds, centres on 1500 and clamps to 1000..2000", () => {
  assert.equal(PWM_NEUTRAL, 1500);
  assert.equal(toPwm(0), 1500);
  assert.equal(toPwm(1), 2000);
  assert.equal(toPwm(-1), 1000);
  assert.equal(toPwm(5), 2000);
  assert.equal(toPwm(-5), 1000);
  assert.equal(toPwm(0.5, 250), 1625);
  assert.equal(toPwm(0.3333, 500), 1667);
});

test("commandToPwm: motors are limited to 1500 ± span (default 250), the rudder always gets the full range", () => {
  assert.equal(DEFAULT_MOTOR_SPAN, 250);
  assert.deepEqual(commandToPwm({ left: 1, right: -1, rudder: 1 }, DEFAULT_MOTOR_SPAN), { left: 1750, right: 1250, rudder: 2000 });
  assert.deepEqual(commandToPwm({ left: 0.5, right: 0, rudder: -1 }, DEFAULT_MOTOR_SPAN), { left: 1625, right: 1500, rudder: 1000 });
  assert.deepEqual(commandToPwm({ left: 1, right: 1, rudder: 0 }), { left: 2000, right: 2000, rudder: 1500 });   // no span argument = the full ±500
  assert.deepEqual(commandToPwm({ left: 1, right: 1, rudder: 0 }, 0), { left: 1500, right: 1500, rudder: 1500 });
  assert.deepEqual(commandToPwm({ left: 1, right: 1, rudder: 0 }, 9999), { left: 2000, right: 2000, rudder: 1500 });   // span clamps to MAX
  assert.deepEqual(commandToPwm({ left: 1, right: 1, rudder: 0 }, -50), { left: 1500, right: 1500, rudder: 1500 });
  assert.equal(MAX_MOTOR_SPAN, 500);
});

test("pwmToChannels drives RC1, RC3 and RC6 and leaves every other channel alone", () => {
  assert.deepEqual(pwmToChannels({ left: 1600, right: 1400, rudder: 1700 }), [1600, RC_CHANNEL_IGNORE, 1400, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, 1700, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE]);
  assert.deepEqual(rudderNeutralChannels(), [RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, 1500, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE]);
  assert.equal(RC_CHANNEL_IGNORE, 0xffff);
});

test("ReversePause: same direction passes straight through, zero is always zero", () => {
  const p = new ReversePause();
  assert.equal(p.apply(0.4, 0), 0.4);
  assert.equal(p.apply(0.9, 20), 0.9);
  assert.equal(p.apply(0, 40), 0);
  assert.equal(p.apply(0.2, 60), 0.2);   // resuming the same direction after neutral is not a reversal
});

test("ReversePause: a reversal is held at neutral for REVERSE_PAUSE_MS, then released", () => {
  assert.equal(REVERSE_PAUSE_MS, 500);
  const p = new ReversePause();
  assert.equal(p.apply(0.8, 1000), 0.8);                       // forward
  assert.equal(p.apply(-0.8, 1050), 0);                        // reversal begins: neutral
  assert.equal(p.apply(-0.8, 1100), 0);
  assert.equal(p.apply(-0.8, 1549), 0);                        // 499 ms in: still held
  assert.equal(p.apply(-0.8, 1550), -0.8);                     // 500 ms in: released
  assert.equal(p.apply(-0.5, 1600), -0.5);                     // and stays released
  assert.equal(p.apply(0.5, 1650), 0);                         // reversing back starts a new pause
  assert.equal(p.apply(0.5, 2149), 0);
  assert.equal(p.apply(0.5, 2150), 0.5);
});

test("ReversePause: the first command from rest can go either way", () => {
  assert.equal(new ReversePause().apply(-1, 1000), -1);
  assert.equal(new ReversePause().apply(1, 1000), 1);
});

test("ReversePause: stopping at neutral first does not skip the pause; it is timed from the first neutral sample", () => {
  const p = new ReversePause();
  p.apply(1, 1000);
  assert.equal(p.apply(0, 1100), 0);                           // neutral: the clock starts at 1100
  assert.equal(p.apply(-1, 1300), 0);                          // 200 ms at neutral: still held
  assert.equal(p.apply(-1, 1599), 0);
  assert.equal(p.apply(-1, 1600), -1);                         // 500 ms after the first neutral sample
});

test("ReversePause: after a long enough rest at neutral a reversal goes straight through", () => {
  const p = new ReversePause();
  p.apply(1, 1000);
  p.apply(0, 1100);
  assert.equal(p.apply(-1, 1700), -1);                         // 600 ms at neutral
});
