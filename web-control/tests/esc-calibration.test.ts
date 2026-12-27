// ESC calibration all-stop (D11): Esc, an arm and a lost link put the motor functions back. Run with: npm test
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { makeEscHarness, type EscHarness } from "./support/esc-harness.ts";

let h: EscHarness | null = null;
afterEach(() => { h?.dispose(); h = null; });

/** start a calibration and let it reach the "hold at max" step */
async function startToMax(x: EscHarness) {
  void x.cal.start();
  await x.advance(200);
  assert.equal(x.cal.getState().step, "max");
}

test("happy path is unchanged: start → next → finish restores the functions", async () => {
  h = makeEscHarness();
  await startToMax(h);
  assert.deepEqual(h.servoCommands, [[1, 2000], [3, 2000]]);
  assert.equal(h.param("SERVO1_FUNCTION"), 0);
  void h.cal.next(); await h.advance(200);
  assert.equal(h.cal.getState().step, "min");
  assert.deepEqual(h.servoCommands.slice(2), [[1, 1000], [3, 1000]]);
  void h.cal.finish(); await h.advance(200);
  assert.equal(h.cal.getState().step, "done");
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
  assert.equal(h.param("SERVO3_FUNCTION"), 74);
  assert.equal(h.storage.size, 0, "nothing left to restore");
});

test("D11: Esc while the outputs are held aborts and restores both functions", async () => {
  h = makeEscHarness();
  await startToMax(h);
  h.panic();
  await h.advance(300);
  const s = h.cal.getState();
  assert.equal(s.step, "idle");
  assert.match(s.message, /Esc pressed/);
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
  assert.equal(h.param("SERVO3_FUNCTION"), 74);
  assert.equal(h.storage.size, 0);
});

test("D11: Esc at the minimum step restores too", async () => {
  h = makeEscHarness();
  await startToMax(h);
  void h.cal.next(); await h.advance(200);
  h.panic(); await h.advance(300);
  assert.equal(h.cal.getState().step, "idle");
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
});

test("D11: Esc while still preparing cancels the run and restores", async () => {
  h = makeEscHarness();
  h.muteAfter(1);                              // SERVO1 is taken off its function, the write for SERVO3 never gets an answer
  void h.cal.start();
  await h.advance(300);
  assert.equal(h.cal.getState().step, "preparing");
  assert.equal(h.param("SERVO1_FUNCTION"), 0);
  h.muteAfter(null);
  h.panic();
  await h.advance(500);
  assert.equal(h.cal.getState().step, "idle");
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
  assert.equal(h.param("SERVO3_FUNCTION"), 74);
  assert.equal(h.servoCommands.length <= 1, true, "did not go on to hold 2000 µs on every output");
});

test("D11: Esc with nothing held does nothing", async () => {
  h = makeEscHarness();
  h.panic(); await h.advance(100);
  assert.equal(h.setParams.length, 0);
  assert.equal(h.cal.getState().step, "idle");
});

test("D11: an arm detected during calibration aborts and restores", async () => {
  h = makeEscHarness();
  await startToMax(h);
  h.arm();
  await h.advance(600);
  assert.equal(h.cal.getState().step, "idle");
  assert.match(h.cal.getState().message, /boat armed/);
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
});

test("D11: an arm detected while still preparing is caught too", async () => {
  h = makeEscHarness();
  void h.cal.start();
  await h.advance(25);
  h.arm();
  await h.advance(1000);
  assert.equal(h.cal.getState().step, "idle");
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
  assert.equal(h.param("SERVO3_FUNCTION"), 74);
});

test("D11: link loss while held shows an error, then restores by itself when the link and parameters are back", async () => {
  h = makeEscHarness();
  await startToMax(h);
  h.dropLink();
  await h.advance(300);
  assert.equal(h.cal.getState().step, "error");
  assert.match(h.cal.getState().message, /restored automatically/);
  assert.equal(h.param("SERVO1_FUNCTION"), 0, "cannot restore without a link");
  assert.equal(h.storage.size, 1, "originals kept for the restore");
  h.restoreLink();
  await h.advance(600);
  assert.equal(h.cal.getState().step, "idle");
  assert.equal(h.param("SERVO1_FUNCTION"), 73);
  assert.equal(h.param("SERVO3_FUNCTION"), 74);
  assert.equal(h.storage.size, 0);
});

test("D11: no automatic restore until the parameter table is back", async () => {
  h = makeEscHarness();
  await startToMax(h);
  h.dropLink();
  await h.advance(300);
  h.patch({ connected: true, linkPhase: "heartbeat", params: { ...h.state().params, loading: true } });
  const before = h.setParams.length;
  await h.advance(600);
  assert.equal(h.setParams.length, before);
});

test("D11: calibration cannot start while the daemon is not responding", () => {
  h = makeEscHarness();
  h.patch({ liveness: "stale" });
  void h.cal.start();
  assert.equal(h.cal.getState().step, "error");
  assert.match(h.cal.getState().message, /daemon/);
});
