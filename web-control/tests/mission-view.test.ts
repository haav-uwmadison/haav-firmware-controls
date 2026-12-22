// Run with: npm test   (node --test, TypeScript types stripped by Node)
import { test } from "node:test";
import assert from "node:assert/strict";
import { armControl, armedStatus, controllerStatus, deriveAlerts, documentTitle, fixStatus, hasFault, linkControl, linkStatus, nextStep, outputControl, outputStatus, runSteps } from "../components/mission-view.ts";

const base = { connected: false, connecting: false, armPending: false as const, sending: false, startBlockedReason: "Connect to the Pixhawk first" as string | null, armed: null as boolean | null };

test("arm tile: same enable rules the old status bar used", () => {
  assert.deepEqual(armControl({ ...base }), { kind: "arm", disabled: true });                                   // disconnected
  assert.deepEqual(armControl({ ...base, connected: true, armed: null }), { kind: "arm", disabled: true });     // no heartbeat yet
  assert.deepEqual(armControl({ ...base, connected: true, armed: false }), { kind: "arm", disabled: false });
  assert.deepEqual(armControl({ ...base, connected: true, armed: false, armPending: "arm" }), { kind: "arm", disabled: true });
  assert.deepEqual(armControl({ ...base, connected: true, armed: true }), { kind: "disarm", disabled: false });
  assert.deepEqual(armControl({ ...base, connected: true, armed: true, armPending: "disarm" }), { kind: "disarm", disabled: true });
  assert.deepEqual(armControl({ ...base, connected: false, armed: true }), { kind: "disarm", disabled: true });
});

test("output tile: stop is always available, start only when nothing blocks it", () => {
  assert.deepEqual(outputControl({ ...base, sending: true, startBlockedReason: null }), { kind: "stop", disabled: false, blockedReason: null });
  assert.deepEqual(outputControl({ ...base, sending: true }), { kind: "stop", disabled: false, blockedReason: null });
  assert.deepEqual(outputControl({ ...base }), { kind: "start", disabled: true, blockedReason: "Connect to the Pixhawk first" });
  assert.deepEqual(outputControl({ ...base, startBlockedReason: null }), { kind: "start", disabled: false, blockedReason: null });
});

test("link tile: connect is blocked only while a connect is in flight", () => {
  assert.deepEqual(linkControl({ ...base }), { kind: "connect", disabled: false });
  assert.deepEqual(linkControl({ ...base, connecting: true }), { kind: "connect", disabled: true });
  assert.deepEqual(linkControl({ ...base, connected: true }), { kind: "disconnect", disabled: false });
});

test("armed status: pending and unknown states win over the heartbeat flag", () => {
  assert.deepEqual(armedStatus({ armPending: "arm", linkPhase: "heartbeat", armed: false }), { label: "Arming…", tone: "warn", armed: false });
  assert.deepEqual(armedStatus({ armPending: "disarm", linkPhase: "heartbeat", armed: true }), { label: "Disarming…", tone: "warn", armed: false });
  assert.deepEqual(armedStatus({ armPending: false, linkPhase: "lost", armed: true }), { label: "Unknown", tone: "warn", armed: false });
  assert.deepEqual(armedStatus({ armPending: false, linkPhase: "disconnected", armed: null }), { label: "—", tone: "idle", armed: false });
  assert.deepEqual(armedStatus({ armPending: false, linkPhase: "heartbeat", armed: true }), { label: "Armed", tone: "danger", armed: true });
  assert.deepEqual(armedStatus({ armPending: false, linkPhase: "heartbeat", armed: false }), { label: "Disarmed", tone: "idle", armed: false });
});

test("link and output statuses cover every phase", () => {
  for (const phase of ["disconnected", "opening", "no-data", "no-frames", "waiting", "heartbeat", "lost", "failed", "port-lost"] as const) assert.ok(linkStatus(phase, 3).label);
  assert.equal(linkStatus("lost", 7).label, "Heartbeat lost 7 s");
  assert.equal(linkStatus("lost", 7).tone, "danger");
  assert.equal(linkStatus("heartbeat", 0).tone, "ok");
  for (const phase of ["idle", "sending", "stopped", "error"] as const) assert.ok(outputStatus(phase).label);
  assert.equal(outputStatus("sending").tone, "ok");
  assert.equal(outputStatus("error").tone, "danger");
  assert.equal(controllerStatus(false, true).tone, "danger");
  assert.equal(controllerStatus(false, false).tone, "idle");
  assert.equal(controllerStatus(true, true).tone, "ok");
});

test("alerts: quiet when healthy, danger first, banner text preserved", () => {
  const healthy = { banner: null, linkPhase: "heartbeat" as const, lostSeconds: 0, controllerLost: false, outputPhase: "idle" as const };
  assert.deepEqual(deriveAlerts(healthy), []);
  assert.equal(hasFault(deriveAlerts(healthy)), false);

  const failsafe = deriveAlerts({ ...healthy, banner: "Controller lost: outputs set to neutral and disarm sent.", controllerLost: true, outputPhase: "stopped" });
  assert.equal(failsafe.length, 1);
  assert.equal(failsafe[0].title, "Controller lost: outputs set to neutral and disarm sent.");
  assert.equal(failsafe[0].tone, "danger");
  assert.equal(hasFault(failsafe), true);

  const mixed = deriveAlerts({ ...healthy, banner: "Serial write failed: output stopped.", outputPhase: "error", linkPhase: "no-frames" });
  assert.equal(mixed[0].tone, "danger");
  assert.equal(mixed[1].tone, "warn");

  assert.equal(deriveAlerts({ ...healthy, linkPhase: "lost", lostSeconds: 9 })[0].title, "Pixhawk heartbeat lost for 9 s");
  assert.equal(deriveAlerts({ ...healthy, linkPhase: "port-lost" })[0].tone, "danger");
  assert.equal(deriveAlerts({ ...healthy, linkPhase: "no-data" })[0].tone, "warn");
});

test("run steps point at the first unfinished step", () => {
  const controller = { connected: false } as never;
  const s = { connected: false, connecting: false, linkPhase: "disconnected" as const, controller, sending: false, telemetry: { armed: null } as never };
  assert.equal(nextStep(runSteps(s))?.label, "Link");
  assert.match(nextStep(runSteps(s))!.hint, /Press L/);
  assert.match(nextStep(runSteps({ ...s, connected: true, linkPhase: "lost" }))!.hint, /heartbeat/);
  const linked = { ...s, connected: true, linkPhase: "heartbeat" as const, telemetry: { armed: false } as never };
  assert.equal(nextStep(runSteps(linked))?.label, "Controller");
  const withPad = { ...linked, controller: { connected: true } as never };
  assert.equal(nextStep(runSteps(withPad))?.label, "Arm");
  const armed = { ...withPad, telemetry: { armed: true } as never };
  assert.equal(nextStep(runSteps(armed))?.label, "Output");
  assert.equal(nextStep(runSteps({ ...armed, sending: true })), null);
});

test("gps fix label and document title", () => {
  assert.deepEqual(fixStatus(null), { label: "No GPS data", tone: "idle", hasFix: false });
  assert.deepEqual(fixStatus({ fixType: 3, satellites: 11 }), { label: "3D fix · 11 sats", tone: "ok", hasFix: true });
  assert.deepEqual(fixStatus({ fixType: 1, satellites: 2 }), { label: "No fix · 2 sats", tone: "warn", hasFix: false });
  assert.equal(documentTitle(false, false, false), "Mission");
  assert.equal(documentTitle(true, true, false), "● Armed · sending · Mission");
  assert.equal(documentTitle(true, false, true), "⚠ Fault · Mission");
});
