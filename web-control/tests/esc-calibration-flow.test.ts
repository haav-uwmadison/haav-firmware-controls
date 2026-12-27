// Tests for lib/esc-calibration.ts with a fake MissionApi (a Pixhawk that echoes parameters and ACKs servo
// commands, or does not, on demand) and in-memory storage. What matters here is the safety property: the motor
// outputs are taken off their functions only for the calibration and are always written back, including after
// errors, aborts and page reloads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { escCalBlockedReason, EscCalibration, escCalNeedsRestore, ESC_CAL_MAX_PWM, ESC_CAL_MIN_PWM, motorOutputs } from "../lib/esc-calibration.ts";
import { MAV_CMD } from "../lib/mavlink.ts";
import type { MissionApi } from "../lib/mission-api.ts";
import { blankParams, initialMissionState, type MissionState, type Param } from "../lib/mission-controller.ts";
import { fakeClock, MemoryStorage } from "./support/fakes.ts";

const param = (name: string, value: number, index = 0): Param => ({ name, value, type: 4, index });

function missionState(patch: Partial<MissionState> = {}, params: Param[] = [param("SERVO1_FUNCTION", 73, 0), param("SERVO2_FUNCTION", 74, 1), param("SERVO3_FUNCTION", 145, 2)]): MissionState {
  const byName = Object.fromEntries(params.map(p => [p.name, p]));
  return {
    ...initialMissionState,
    connected: true, linkPhase: "heartbeat",
    telemetry: { ...initialMissionState.telemetry, armed: false },
    params: { ...blankParams, byName, count: params.length, received: params.length },
    ...patch,
  };
}

/** A MissionApi whose Pixhawk behaves: PARAM_SET echoes, DO_SET_SERVO ACKs. Flip the switches to break it. */
class FakeApi implements MissionApi {
  state: MissionState;
  calls: string[] = [];
  echoParams = true;
  ackServo: "accepted" | "none" | number = "accepted";
  private listeners = new Set<() => void>();
  private panicListeners = new Set<() => void>();
  constructor(state: MissionState = missionState()) { this.state = state; }
  getState = () => this.state;
  subscribe = (l: () => void) => { this.listeners.add(l); return () => { this.listeners.delete(l); }; };
  onPanic = (l: () => void) => { this.panicListeners.add(l); return () => { this.panicListeners.delete(l); }; };
  update(patch: Partial<MissionState>) { this.state = { ...this.state, ...patch }; for (const l of this.listeners) l(); }
  setParam(name: string, value: number) {
    this.calls.push(`param ${name}=${value}`);
    if (this.echoParams) this.update({ params: { ...this.state.params, byName: { ...this.state.params.byName, [name]: { ...this.state.params.byName[name], name, value } } } });
  }
  sendCommand(command: number, params: number[] = []) {
    this.calls.push(`cmd ${command} ${params.join(",")}`);
    if (this.ackServo === "none") return;
    const result = this.ackServo === "accepted" ? 0 : this.ackServo;
    this.update({ lastAck: { command, result, seq: (this.state.lastAck?.seq ?? 0) + 1 } });
  }
  start() {} dispose() {} setBaud() {} setMotorSpan() {} setMotorReverse() {} clearTrail() {} refreshParams() {} connect() {} disconnect() {}
  startOutput() {} stopOutput() {} arm() {} disarm() {} panic() {} handleShortcut() {}
}

function setup(api = new FakeApi()) {
  const clock = fakeClock();
  const storage = new MemoryStorage();
  const cal = new EscCalibration(api, storage);
  cal.hydrate();
  const run = async <T>(promise: Promise<T>, ms = 0): Promise<T> => { await clock.advance(ms); return promise; };
  /** Resolves `promise` while advancing the clock, so the polling waits inside the calibration can time out. */
  const drive = async (promise: Promise<void>, maxMs = 30_000): Promise<void> => {
    let done = false;
    void promise.then(() => { done = true; }, () => { done = true; });
    for (let t = 0; t < maxMs && !done; t += 50) await clock.advance(50, 50);
    await promise;
  };
  return { api, cal, storage, clock, run, drive, stop: () => { cal.dispose(); clock.stop(); } };
}

const KEY = "mission.escCalibration";

// ---- pure helpers ---------------------------------------------------------------------------------

test("motorOutputs finds Throttle, ThrottleLeft and ThrottleRight outputs in channel order", () => {
  const s = missionState({}, [param("SERVO3_FUNCTION", 74), param("SERVO1_FUNCTION", 73), param("SERVO2_FUNCTION", 145), param("SERVO9_FUNCTION", 70), param("RC1_MIN", 1000), param("SERVO4_MIN", 73)]);
  assert.deepEqual(motorOutputs(s), [
    { channel: 1, func: 73, name: "ThrottleLeft" }, { channel: 3, func: 74, name: "ThrottleRight" }, { channel: 9, func: 70, name: "Throttle" },
  ]);
});

test("escCalBlockedReason lists every reason in the order the operator should fix them", () => {
  assert.equal(escCalBlockedReason(missionState({ connected: false })), "Connect to the Pixhawk first");
  assert.equal(escCalBlockedReason(missionState({ linkPhase: "lost" })), "Waiting for the Pixhawk heartbeat");
  assert.equal(escCalBlockedReason(missionState({ telemetry: { ...initialMissionState.telemetry, armed: true } })), "Disarm first");
  assert.equal(escCalBlockedReason(missionState({ telemetry: { ...initialMissionState.telemetry, armed: null } })), "Disarm first");
  assert.equal(escCalBlockedReason(missionState({ sending: true })), "Stop control output first");
  const s = missionState();
  assert.equal(escCalBlockedReason({ ...s, params: { ...s.params, loading: true } }), "Parameters are still loading");
  assert.equal(escCalBlockedReason({ ...s, params: { ...s.params, received: 0 } }), "Parameters have not loaded");
  assert.match(escCalBlockedReason(missionState({}, [param("SERVO1_FUNCTION", 145)]))!, /No motor outputs found/);
  assert.equal(escCalBlockedReason(s), null);
});

test("escCalNeedsRestore: channels remembered as motors that the Pixhawk currently reports as Disabled", () => {
  const s = missionState({}, [param("SERVO1_FUNCTION", 0), param("SERVO2_FUNCTION", 74)]);
  assert.deepEqual(escCalNeedsRestore(s, { 1: 73, 2: 74 }), [1]);
  assert.deepEqual(escCalNeedsRestore(s, {}), []);
  assert.deepEqual(escCalNeedsRestore(missionState({}, []), { 1: 73 }), [], "unknown parameter is not treated as disabled");
});

// ---- happy path -----------------------------------------------------------------------------------

test("full run: disable functions, hold max, drop to min, restore functions; storage holds the originals only while outputs are off their functions", async () => {
  const t = setup();
  try {
    await t.drive(t.cal.start());
    assert.equal(t.cal.getState().step, "max");
    assert.deepEqual(t.api.calls, ["param SERVO1_FUNCTION=0", "param SERVO2_FUNCTION=0", `cmd ${MAV_CMD.DO_SET_SERVO} 1,${ESC_CAL_MAX_PWM}`, `cmd ${MAV_CMD.DO_SET_SERVO} 2,${ESC_CAL_MAX_PWM}`]);
    assert.deepEqual(JSON.parse(t.storage.getItem(KEY)!), { 1: 73, 2: 74 }, "originals are saved before anything is changed");
    assert.match(t.cal.getState().message, /Outputs 1 and 2 at 2000/);

    await t.drive(t.cal.next());
    assert.equal(t.cal.getState().step, "min");
    assert.deepEqual(t.api.calls.slice(4), [`cmd ${MAV_CMD.DO_SET_SERVO} 1,${ESC_CAL_MIN_PWM}`, `cmd ${MAV_CMD.DO_SET_SERVO} 2,${ESC_CAL_MIN_PWM}`]);
    assert.notEqual(t.storage.getItem(KEY), null, "still remembered until finished");

    await t.drive(t.cal.finish());
    assert.equal(t.cal.getState().step, "done");
    assert.deepEqual(t.api.calls.slice(6), ["param SERVO1_FUNCTION=73", "param SERVO2_FUNCTION=74"]);
    assert.equal(t.storage.getItem(KEY), null, "nothing left to restore");
    assert.deepEqual(t.cal.getState().originals, {});
    assert.equal(t.api.getState().params.byName["SERVO1_FUNCTION"].value, 73);
  } finally { t.stop(); }
});

test("start is refused with the blocked reason, and nothing is written", async () => {
  const t = setup(new FakeApi(missionState({ sending: true })));
  try {
    await t.drive(t.cal.start());
    assert.deepEqual({ step: t.cal.getState().step, message: t.cal.getState().message }, { step: "error", message: "Stop control output first" });
    assert.deepEqual(t.api.calls, []);
    assert.equal(t.storage.getItem(KEY), null);
  } finally { t.stop(); }
});

test("next, finish and abort are ignored in the wrong step; start is ignored while a run is in progress", async () => {
  const t = setup();
  try {
    await t.drive(t.cal.next()); await t.drive(t.cal.finish()); await t.drive(t.cal.abort());
    assert.equal(t.cal.getState().step, "idle");
    assert.deepEqual(t.api.calls, []);
    await t.drive(t.cal.start());
    const calls = t.api.calls.length;
    await t.drive(t.cal.start());
    await t.drive(t.cal.finish());                              // not at 'min' yet
    assert.equal(t.api.calls.length, calls);
    assert.equal(t.cal.getState().step, "max");
  } finally { t.stop(); }
});

// ---- abort, errors and recovery -------------------------------------------------------------------

test("abort at max or min restores the motor functions and returns to idle", async () => {
  for (const stage of ["max", "min"] as const) {
    const t = setup();
    try {
      await t.drive(t.cal.start());
      if (stage === "min") await t.drive(t.cal.next());
      t.api.calls.length = 0;
      await t.drive(t.cal.abort());
      assert.equal(t.cal.getState().step, "idle", stage);
      assert.deepEqual(t.api.calls, ["param SERVO1_FUNCTION=73", "param SERVO2_FUNCTION=74"], stage);
      assert.equal(t.storage.getItem(KEY), null, stage);
      assert.match(t.cal.getState().message, /aborted/);
    } finally { t.stop(); }
  }
});

test("a parameter write that is never echoed is retried 3 times, then the run fails and says to press Restore", async () => {
  const api = new FakeApi();
  api.echoParams = false;
  const t = setup(api);
  try {
    await t.drive(t.cal.start());
    const s = t.cal.getState();
    assert.equal(s.step, "error");
    assert.equal(t.api.calls.filter(c => c === "param SERVO1_FUNCTION=0").length, 3);
    assert.match(s.message, /did not confirm SERVO1_FUNCTION = 0/);
    assert.match(s.message, /Press Restore outputs/);
    assert.notEqual(t.storage.getItem(KEY), null, "originals stay saved so a restore is possible");
  } finally { t.stop(); }
});

test("restore after an error writes the saved functions back and clears the saved state", async () => {
  const api = new FakeApi();
  api.ackServo = "none";
  const t = setup(api);
  try {
    await t.drive(t.cal.start());                               // functions disabled, but the servo command is never ACKed
    assert.equal(t.cal.getState().step, "error");
    assert.match(t.cal.getState().message, /No ACK for setting output 1 to 2000/);
    assert.equal(t.api.calls.filter(c => c.startsWith("cmd")).length, 3, "three attempts");
    assert.equal(t.api.getState().params.byName["SERVO1_FUNCTION"].value, 0, "the boat cannot drive right now");
    t.api.calls.length = 0;
    await t.drive(t.cal.restore());
    assert.equal(t.cal.getState().step, "idle");
    assert.equal(t.api.getState().params.byName["SERVO1_FUNCTION"].value, 73);
    assert.equal(t.api.getState().params.byName["SERVO2_FUNCTION"].value, 74);
    assert.equal(t.storage.getItem(KEY), null);
    assert.equal(t.cal.getState().message, "Motor outputs restored.");
  } finally { t.stop(); }
});

test("a refused servo command (result != 0) fails immediately, naming the output and the result", async () => {
  const api = new FakeApi();
  api.ackServo = 4;
  const t = setup(api);
  try {
    await t.drive(t.cal.start());
    assert.equal(t.cal.getState().step, "error");
    assert.match(t.cal.getState().message, /refused to set output 1 to 2000 µs \(result 4\)/);
    assert.equal(t.api.calls.filter(c => c.startsWith("cmd")).length, 1, "no retry on an explicit refusal");
  } finally { t.stop(); }
});

test("restore that cannot be confirmed leaves the originals saved and reports an error", async () => {
  const api = new FakeApi();
  const t = setup(api);
  try {
    await t.drive(t.cal.start());
    api.echoParams = false;
    await t.drive(t.cal.abort());
    assert.equal(t.cal.getState().step, "error");
    assert.notEqual(t.storage.getItem(KEY), null);
    assert.deepEqual(t.cal.getState().originals, { 1: 73, 2: 74 });
  } finally { t.stop(); }
});

// ---- reload and guards ----------------------------------------------------------------------------

test("a reload mid-calibration: hydrate() finds the saved originals and restore() puts them back", async () => {
  const t1 = setup();
  await t1.drive(t1.cal.start());
  const saved = t1.storage.getItem(KEY)!;
  const stateAfter = missionState({}, [param("SERVO1_FUNCTION", 0, 0), param("SERVO2_FUNCTION", 0, 1)]);
  t1.stop();

  const api = new FakeApi(stateAfter);
  const t2 = setup(api);
  try {
    t2.storage.setItem(KEY, saved);
    t2.cal.hydrate();
    assert.deepEqual(t2.cal.getState().originals, { 1: 73, 2: 74 });
    assert.deepEqual(escCalNeedsRestore(api.getState(), t2.cal.getState().originals), [1, 2]);
    await t2.drive(t2.cal.restore());
    assert.equal(api.getState().params.byName["SERVO1_FUNCTION"].value, 73);
    assert.equal(api.getState().params.byName["SERVO2_FUNCTION"].value, 74);
    assert.equal(t2.storage.getItem(KEY), null);
  } finally { t2.stop(); }
});

test("hydrate ignores corrupt saved data", () => {
  const clock = fakeClock();
  try {
    for (const bad of ["{oops", JSON.stringify({ a: 1, "2": "x" }), "null", "42", '"text"']) {
      const storage = new MemoryStorage(); storage.setItem(KEY, bad);
      const cal = new EscCalibration(new FakeApi(), storage); cal.hydrate();
      assert.deepEqual(cal.getState().originals, {}, bad);
    }
    const storage = new MemoryStorage(); storage.setItem(KEY, JSON.stringify({ 1: 73, "x": 5, 2: "74" }));
    const cal = new EscCalibration(new FakeApi(), storage); cal.hydrate();
    assert.deepEqual(cal.getState().originals, { 1: 73 }, "only numeric channel -> numeric function pairs survive");
  } finally { clock.stop(); }
});

test("KNOWN GAP: saved originals that are a JSON array are rejected instead of being read as channels 0, 1, ...", { todo: "esc-calibration: loadOriginals accepts an array, so [1,2] would restore SERVO0_FUNCTION=1 and SERVO1_FUNCTION=2" }, () => {
  const clock = fakeClock();
  try {
    const storage = new MemoryStorage(); storage.setItem(KEY, "[1,2]");
    const cal = new EscCalibration(new FakeApi(), storage); cal.hydrate();
    assert.deepEqual(cal.getState().originals, {});
  } finally { clock.stop(); }
});

test("guard: losing the Pixhawk link while outputs are held turns the run into an error that says to restore after reconnecting", async () => {
  const t = setup();
  try {
    await t.drive(t.cal.start());
    assert.equal(t.cal.getState().step, "max");
    t.api.update({ connected: false });
    await t.clock.advance(300);
    assert.equal(t.cal.getState().step, "error");
    assert.match(t.cal.getState().message, /Link lost while Outputs 1 and 2 were held/);
    assert.notEqual(t.storage.getItem(KEY), null, "originals are kept for the restore");
    assert.deepEqual(t.api.calls.filter(c => c.startsWith("param")).slice(2), [], "nothing is written over a dead link");
  } finally { t.stop(); }
});

test("guard: a heartbeat timeout counts as link loss too", async () => {
  const t = setup();
  try {
    await t.drive(t.cal.start());
    t.api.update({ linkPhase: "lost" });
    await t.clock.advance(300);
    assert.equal(t.cal.getState().step, "error");
  } finally { t.stop(); }
});

test("guard: if the boat becomes armed while outputs are held, the run is aborted and the functions are restored", async () => {
  const t = setup();
  try {
    await t.drive(t.cal.start());
    t.api.calls.length = 0;
    t.api.update({ telemetry: { ...t.api.getState().telemetry, armed: true } });
    for (let i = 0; i < 40; i++) await t.clock.advance(50, 50);
    assert.equal(t.cal.getState().step, "idle");
    assert.deepEqual(t.api.calls, ["param SERVO1_FUNCTION=73", "param SERVO2_FUNCTION=74"]);
  } finally { t.stop(); }
});

test("dispose while a run is in progress stops it without writing more parameters", async () => {
  const api = new FakeApi();
  api.echoParams = false;                                       // start() is waiting for an echo that never comes
  const t = setup(api);
  try {
    const run = t.cal.start();
    await t.clock.advance(100, 50);
    t.cal.dispose();
    await t.drive(run);
    const writes = api.calls.length;
    await t.clock.advance(5000, 50);
    assert.equal(api.calls.length, writes, "no further parameter writes after dispose");
    assert.notEqual(t.storage.getItem(KEY), null, "the originals stay saved so a restore is still possible");
  } finally { t.stop(); }
});

test("KNOWN GAP: a calibration disposed mid-run can be restored after hydrate() (same instance)", { todo: "esc-calibration: fail() returns early when disposed, so busy stays true and restore() is ignored until a page reload" }, async () => {
  const api = new FakeApi();
  api.echoParams = false;
  const t = setup(api);
  try {
    const run = t.cal.start();
    await t.clock.advance(100, 50);
    t.cal.dispose();
    await t.drive(run);
    api.echoParams = true;
    t.cal.hydrate();
    await t.drive(t.cal.restore());
    assert.equal(t.storage.getItem(KEY), null, "functions restored and saved state cleared");
  } finally { t.stop(); }
});

