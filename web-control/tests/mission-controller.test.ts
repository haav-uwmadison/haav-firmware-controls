// Safety rules of the in-browser backend, driven through the real MissionController (see support/mission-harness.ts).
// Run with: npm test
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { makeHarness, MAV_CMD, type Harness } from "./support/mission-harness.ts";

let h: Harness | null = null;
afterEach(() => { h?.dispose(); h = null; });

const armCommands = (x: Harness) => x.commands(MAV_CMD.COMPONENT_ARM_DISARM);
const modeCommands = (x: Harness) => x.commands(MAV_CMD.DO_SET_MODE);

// ---- unchanged behaviour (characterization) --------------------------------------------------------

test("normal run: neutral sticks start output; stick deflection maps to PWM at 20 Hz with a 1 Hz heartbeat", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  assert.equal(h.state().sending, true);
  h.pad({ ly: 0.55, ry: -1, lt: 0, rt: 0.5 });   // left: (0.55-0.1)/0.9 = 0.5 → +125 µs; right: full reverse → pause first
  await h.advance(1000);
  const overrides = h.overrides();
  assert.ok(overrides.length >= 19 && overrides.length <= 21, `about 20 overrides in 1 s, got ${overrides.length}`);
  const last = overrides.at(-1)!.channels!;
  assert.equal(last[0], 1625);         // RC1 left motor
  assert.equal(last[5], 1750);         // RC6 rudder = rt - lt = 0.5
  assert.equal(h.writes.filter(w => w.id === 0).length >= 1, true, "GCS heartbeat sent");
});

test("controller lost while sending: neutral then disarm (unchanged)", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  await h.advance(100);
  h.writes.length = 0;
  h.pad({ connected: false });
  await h.advance(100);
  assert.equal(h.state().sending, false);
  assert.deepEqual(h.overrides().at(0)?.channels?.filter((_, i) => [0, 2, 5].includes(i)), [1500, 1500, 1500]);
  assert.equal(armCommands(h).at(-1)?.params?.[0], 0, "disarm requested");
});

test("B disarms instantly once the wake-up window has passed (unchanged)", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.pad({ b: true });
  await h.advance(20);
  assert.equal(armCommands(h).length, 1);
  assert.equal(armCommands(h)[0].params?.[0], 0);
});

// ---- D9: neutral-stick gate -------------------------------------------------------------------------

test("D9: output cannot start with the sticks held (the review's probe E: first frame was 1750/1750)", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.pad({ ly: 1, ry: 1, rt: 1 });
  await h.advance(1000);              // held for a long time: still blocked
  h.mc.startOutput();
  await h.advance(200);
  assert.equal(h.state().sending, false);
  assert.equal(h.overrides().length, 0, "nothing was sent");
  assert.match(h.state().startBlockedReason ?? "", /Center the sticks/);
  assert.ok(h.state().logs.some(l => l.kind === "warn" && /center both sticks/i.test(l.text)));
});

test("D9: sticks must rest for 300 ms; each trigger and each driving stick counts", async () => {
  h = await makeHarness();
  await h.settledPad();
  for (const held of [{ ly: 0.2 }, { ry: -0.2 }, { lt: 0.2 }, { rt: 0.2 }]) {
    h.pad({ ly: 0, ry: 0, lt: 0, rt: 0 });
    await h.advance(400);
    h.pad(held);
    h.mc.startOutput();
    assert.equal(h.state().sending, false, `blocked by ${JSON.stringify(held)}`);
  }
  h.pad({ ly: 0.05, ry: -0.05, lt: 0.02, rt: 0.02 });   // inside the deadzone / at rest
  await h.advance(250);
  h.mc.startOutput();
  assert.equal(h.state().sending, false, "only 250 ms of rest");
  await h.advance(60);
  h.pad({});            // a fresh sample, as the browser delivers every frame
  h.mc.startOutput();
  assert.equal(h.state().sending, true, "300 ms of rest");
  await h.advance(60);
  assert.deepEqual(h.overrides()[0].channels!.filter((_, i) => [0, 2, 5].includes(i)), [1500, 1500, 1500], "first frame is neutral");
});

test("D9: a stick bumped during the hold restarts the 300 ms", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.pad({ ly: 0.5 });
  await h.advance(20);
  h.pad({ ly: 0 });
  await h.advance(200);
  h.pad({ ly: 0.5 });
  await h.advance(20);
  h.pad({ ly: 0 });
  await h.advance(250);
  h.pad({});
  h.mc.startOutput();
  assert.equal(h.state().sending, false);
  await h.advance(100);
  h.pad({});
  h.mc.startOutput();
  assert.equal(h.state().sending, true);
});

test("D9: the Output tile's reason clears once the sticks have rested", async () => {
  h = await makeHarness();
  h.pad({ connected: true, ly: 1 });
  await h.advance(1500);
  assert.match(h.state().startBlockedReason ?? "", /Center the sticks/);
  h.pad({ ly: 0 });
  await h.advance(400);
  h.pad({});
  assert.equal(h.state().startBlockedReason, null);
});

// ---- D10: arming gesture ----------------------------------------------------------------------------

test("D10: the wake-up press of A does not arm (the review's probe F)", async () => {
  h = await makeHarness();
  h.pad({ connected: true, a: true });        // Chrome lists the pad on the first button press
  await h.advance(5000);                       // operator keeps holding A for 5 s
  assert.equal(modeCommands(h).length + armCommands(h).length, 0, "nothing sent");
  h.pad({ a: false });
  await h.advance(100);
  assert.equal(armCommands(h).length, 0);
});

test("D10: a tap or a short hold of A never arms; ignoring starts fresh after the 1 s window", async () => {
  h = await makeHarness();
  h.pad({ connected: true });
  await h.advance(300);
  h.pad({ a: true }); await h.advance(1000); h.pad({ a: false });     // pressed inside the window, held past it: ignored
  await h.advance(100);
  h.pad({ a: true }); await h.advance(60); h.pad({ a: false });       // tap
  await h.advance(100);
  h.pad({ a: true }); await h.advance(600); h.pad({ a: false });      // 600 ms: not enough
  await h.advance(200);
  assert.equal(armCommands(h).length, 0);
});

test("D10: holding A for 0.7 s arms once (MANUAL, then arm); holding longer does not repeat", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.pad({ a: true });
  await h.advance(650);
  assert.equal(armCommands(h).length, 0, "not yet at 650 ms");
  h.pad({});
  await h.advance(100);
  assert.equal(armCommands(h).length, 1);
  assert.deepEqual(modeCommands(h)[0].params?.slice(0, 2), [1, 0], "MANUAL first");
  assert.equal(armCommands(h)[0].params?.[0], 1);
  h.heartbeat(true);
  await h.advance(3000);       // still holding A
  h.pad({});
  assert.equal(armCommands(h).length, 1, "one arm per press");
});

test("D10: the window restarts when the controller reappears", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.pad({ connected: false });
  await h.advance(100);
  h.pad({ connected: true, a: true });
  await h.advance(1500);
  assert.equal(armCommands(h).length, 0);
});

test("D10: B disarms instantly, including in the first second after the pad appears", async () => {
  h = await makeHarness();
  h.pad({ connected: true });
  await h.advance(200);
  h.pad({ b: true }); await h.advance(20); h.pad({ b: false });
  assert.equal(armCommands(h).length, 1, "disarm inside the window");
  assert.equal(armCommands(h)[0].params?.[0], 0);
  await h.advance(2200);                             // past the window and the 2 s wait for the disarm ACK
  h.pad({ b: true });
  await h.advance(20);
  assert.equal(armCommands(h).length, 2, "and after it");
});

test("D10: the controller reconnects while the boat is armed: B disarms at once, A still cannot arm or re-arm", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.heartbeat(true);
  h.pad({ connected: false });                       // Bluetooth drop
  await h.advance(100);
  h.pad({ connected: true, a: true });               // it comes back; the operator is still pressing A
  await h.advance(300);
  assert.equal(armCommands(h).length, 0, "A ignored in the window");
  h.pad({ a: false, b: true });
  await h.advance(20);
  assert.equal(armCommands(h).length, 1);
  assert.equal(armCommands(h)[0].params?.[0], 0, "disarm");
  assert.equal(modeCommands(h).length, 0, "no set-mode / arm");
});

// ---- D3 / D12: in-browser fallback protections --------------------------------------------------------

test("D3: stale input stops output with neutral and disarm (the review's probe B: it kept driving forever)", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  h.pad({ ly: 0.8 });
  await h.advance(200);
  assert.equal(h.state().sending, true);
  // the input source stops delivering (rAF stalled): `latest()` keeps returning the old sample, still connected
  h.freezeInput();
  await h.advance(400);
  assert.equal(h.state().sending, false, "output stopped");
  assert.equal(h.state().outputPhase, "stopped");
  assert.match(h.state().banner ?? "", /stalled/);
  const lastOverride = h.overrides().at(-1)!.channels!;
  assert.deepEqual([lastOverride[0], lastOverride[2], lastOverride[5]], [1500, 1500, 1500], "neutral frame");
  assert.equal(armCommands(h).at(-1)?.params?.[0], 0, "disarm requested");
});

test("D3: input fresher than 250 ms keeps driving", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  for (let i = 0; i < 40; i++) { h.pad({ ly: 0.8 }); await h.advance(50); }
  assert.equal(h.state().sending, true);
});

test("D3: output will not start from a stale sample", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.freezeInput();
  await h.advance(300);           // no new samples for 300 ms (hidden tab)
  h.mc.startOutput();
  assert.equal(h.state().sending, false);
  assert.match(h.state().startBlockedReason ?? "", /stale/);
});

test("D3: hidden tab while sending stops output, neutral and disarm", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  h.pad({ ly: 0.8 });
  await h.advance(100);
  h.writes.length = 0;
  h.hostEvent("hidden");
  await h.advance(20);
  assert.equal(h.state().sending, false);
  assert.match(h.state().banner ?? "", /hidden/);
  assert.deepEqual(h.overrides()[0].channels!.filter((_, i) => [0, 2, 5].includes(i)), [1500, 1500, 1500]);
  assert.equal(armCommands(h).at(-1)?.params?.[0], 0);
});

test("D3: pagehide while sending stops output, neutral and disarm", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  await h.advance(100);
  h.writes.length = 0;
  h.hostEvent("pagehide");
  await h.advance(20);
  assert.equal(h.state().sending, false);
  assert.equal(h.overrides().length >= 1, true);
  assert.equal(armCommands(h).at(-1)?.params?.[0], 0);
});

test("D3: a hidden tab while idle sends nothing", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.writes.length = 0;
  h.hostEvent("hidden");
  await h.advance(20);
  assert.equal(h.writes.length, 0);
});

test("D3: dispose while sending writes neutral and disarm before the port closes", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  h.pad({ ly: 0.8 });
  await h.advance(100);
  h.writes.length = 0;
  h.mc.dispose();
  await h.advance(50);
  assert.deepEqual(h.overrides().at(0)!.channels!.filter((_, i) => [0, 2, 5].includes(i)), [1500, 1500, 1500]);
  assert.equal(armCommands(h).at(-1)?.params?.[0], 0);
});

test("D3: dispose while idle writes nothing", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.writes.length = 0;
  h.mc.dispose();
  await h.advance(50);
  assert.equal(h.overrides().length + h.commands().length, 0);
});

// ---- D11: DO_SET_SERVO interlock and panic notification ---------------------------------------------

test("D11: set-servo is refused while armed or while the armed state is unknown, and allowed when disarmed", async () => {
  h = await makeHarness({ connect: false });
  await h.mc.connect();
  await h.mc.sendCommand(MAV_CMD.DO_SET_SERVO, [1, 2000]);
  assert.equal(h.commands(MAV_CMD.DO_SET_SERVO).length, 0, "armed state unknown");
  h.heartbeat(true); await h.advance(20);
  await h.mc.sendCommand(MAV_CMD.DO_SET_SERVO, [1, 2000]);
  assert.equal(h.commands(MAV_CMD.DO_SET_SERVO).length, 0, "armed");
  h.heartbeat(false); await h.advance(20);
  await h.mc.sendCommand(MAV_CMD.DO_SET_SERVO, [1, 2000]);
  assert.equal(h.commands(MAV_CMD.DO_SET_SERVO).length, 1, "disarmed");
});

test("D11: panic notifies listeners before stopping", async () => {
  h = await makeHarness();
  await h.settledPad();
  h.mc.startOutput();
  const seen: boolean[] = [];
  const off = h.mc.onPanic(() => seen.push(h!.state().sending));
  h.mc.panic();
  assert.deepEqual(seen, [true], "listener ran first, while output was still on");
  off();
  h.mc.panic();
  assert.equal(seen.length, 1);
});
