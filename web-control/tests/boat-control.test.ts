// The two pure safety rules shared by both backends (mirrored in daemon/src/core/boat_control.*). Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import "./support/register.mjs";

const { ARM_HOLD_MS, isNeutral, NEUTRAL_HOLD_MS, PAD_WAKE_IGNORE_MS, PadGestures } = await import("../lib/boat-control");
const { runSteps } = await import("../components/mission-view");
const { noController } = await import("../lib/gamepad");
const { initialMissionState } = await import("../lib/mission-controller");

const rest = { connected: true, ly: 0, ry: 0, lt: 0, rt: 0 };

test("constants are the approved values", () => {
  assert.equal(NEUTRAL_HOLD_MS, 300);
  assert.equal(PAD_WAKE_IGNORE_MS, 1000);
  assert.equal(ARM_HOLD_MS, 700);
});

test("isNeutral: deadzone on the driving sticks, rest on both triggers, lx/rx do not count, no pad is not neutral", () => {
  assert.equal(isNeutral(rest), true);
  assert.equal(isNeutral({ ...rest, ly: 0.099, ry: -0.099, lt: 0.049, rt: 0.049 }), true);
  assert.equal(isNeutral({ ...rest, ly: 0.1 }), false);
  assert.equal(isNeutral({ ...rest, ry: -0.1 }), false);
  assert.equal(isNeutral({ ...rest, lt: 0.05 }), false);
  assert.equal(isNeutral({ ...rest, rt: 0.05 }), false);
  assert.equal(isNeutral({ ...rest, connected: false }), false);
});

test("PadGestures: ignores everything for 1 s, then needs A held 0.7 s from a fresh press; B is instant", () => {
  const g = new PadGestures();
  const press = { connected: true, a: true, b: false };
  const idle = { connected: true, a: false, b: false };
  assert.deepEqual(g.update(press, 0), { arm: false, disarm: false });           // the wake-up press
  assert.deepEqual(g.update(press, 5000), { arm: false, disarm: false });        // held through the window and after: never arms
  g.update(idle, 5100);
  assert.deepEqual(g.update(press, 5200), { arm: false, disarm: false });
  assert.deepEqual(g.update(press, 5899), { arm: false, disarm: false });
  assert.deepEqual(g.update(press, 5900), { arm: true, disarm: false });
  assert.deepEqual(g.update(press, 6500), { arm: false, disarm: false }, "once per press");
  assert.deepEqual(g.update({ connected: true, a: false, b: true }, 6600), { arm: false, disarm: true });
  assert.deepEqual(g.update({ connected: true, a: false, b: true }, 6620), { arm: false, disarm: false });
});

test("PadGestures: the window starts again when the pad reappears", () => {
  const g = new PadGestures();
  g.update({ connected: true, a: false, b: false }, 0);
  g.update({ connected: false, a: false, b: false }, 2000);
  assert.deepEqual(g.update({ connected: true, a: false, b: true }, 2100), { arm: false, disarm: false });
  g.update({ connected: true, a: false, b: false }, 3200);
  assert.deepEqual(g.update({ connected: true, a: false, b: true }, 3300), { arm: false, disarm: true });
});

test("checklist hints say what the operator now has to do", () => {
  const base = { connected: true, connecting: false, linkPhase: "heartbeat" as const, sending: false, telemetry: { ...initialMissionState.telemetry, armed: false } };
  const withPad = runSteps({ ...base, controller: { ...noController, connected: true } });
  assert.match(withPad[2].hint, /Hold A/);
  assert.match(withPad[3].hint, /Center both sticks/);
  const noPad = runSteps({ ...base, controller: noController });
  assert.match(noPad[1].hint, /will not arm/);
});
