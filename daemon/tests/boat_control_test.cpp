// Characterization tests for core/boat_control.cpp: the controller -> PWM mapping and the reverse pause. They mirror
// web-control/tests/boat-control.test.ts, because the browser and the daemon must produce the same PWM.
#include "core/boat_control.hpp"

#include "test_util.hpp"

using namespace boat;

TEST("deadzone: zero inside it, ramps from zero at the edge to one at full") {
  CHECK_EQ(applyDeadzone(0), 0.0f);
  CHECK_EQ(applyDeadzone(DEADZONE - 0.001f), 0.0f);
  CHECK_EQ(applyDeadzone(-(DEADZONE - 0.001f)), 0.0f);
  CHECK_NEAR(applyDeadzone(DEADZONE), 0, 1e-6);
  CHECK_NEAR(applyDeadzone(1), 1, 1e-6);
  CHECK_NEAR(applyDeadzone(-1), -1, 1e-6);
  CHECK_NEAR(applyDeadzone(0.55f), 0.5, 1e-6);
  CHECK_NEAR(applyDeadzone(-0.55f), -0.5, 1e-6);
}

TEST("controllerToCommand: sticks drive the motors, triggers the rudder, a disconnected pad is neutral") {
  Controller c; c.connected = true;
  c.ly = 1; c.ry = 1;
  Command cmd = controllerToCommand(c);
  CHECK_EQ(cmd.left, 1.0f); CHECK_EQ(cmd.right, 1.0f); CHECK_EQ(cmd.rudder, 0.0f);
  c = Controller{}; c.connected = true; c.ly = -1; c.ry = 0.05f; cmd = controllerToCommand(c);
  CHECK_EQ(cmd.left, -1.0f); CHECK_EQ(cmd.right, 0.0f);
  c = Controller{}; c.connected = true; c.rt = 1; CHECK_EQ(controllerToCommand(c).rudder, 1.0f);
  c = Controller{}; c.connected = true; c.lt = 1; CHECK_EQ(controllerToCommand(c).rudder, -1.0f);
  c = Controller{}; c.connected = true; c.rt = 0.5f; c.lt = 0.5f; CHECK_EQ(controllerToCommand(c).rudder, 0.0f);
  c = Controller{}; c.connected = false; c.ly = 1; c.ry = 1; c.rt = 1; cmd = controllerToCommand(c);
  CHECK_EQ(cmd.left, 0.0f); CHECK_EQ(cmd.right, 0.0f); CHECK_EQ(cmd.rudder, 0.0f);
}

TEST("applyMotorReverse flips only the marked motors, never the rudder") {
  const Command c{0.5f, -0.25f, 0.75f};
  Command r = applyMotorReverse(c, {false, false}); CHECK_EQ(r.left, 0.5f); CHECK_EQ(r.right, -0.25f); CHECK_EQ(r.rudder, 0.75f);
  r = applyMotorReverse(c, {true, false}); CHECK_EQ(r.left, -0.5f); CHECK_EQ(r.right, -0.25f); CHECK_EQ(r.rudder, 0.75f);
  r = applyMotorReverse(c, {false, true}); CHECK_EQ(r.left, 0.5f); CHECK_EQ(r.right, 0.25f);
  r = applyMotorReverse(c, {true, true}); CHECK_EQ(r.left, -0.5f); CHECK_EQ(r.right, 0.25f); CHECK_EQ(r.rudder, 0.75f);
}

TEST("toPwm rounds, centres on 1500 and clamps to 1000..2000") {
  CHECK_EQ(toPwm(0), 1500); CHECK_EQ(toPwm(1), 2000); CHECK_EQ(toPwm(-1), 1000);
  CHECK_EQ(toPwm(5), 2000); CHECK_EQ(toPwm(-5), 1000);
  CHECK_EQ(toPwm(0.5f, 250), 1625); CHECK_EQ(toPwm(0.3333f, 500), 1667);
}

TEST("commandToPwm: motors limited to 1500 +- span (default 250), the rudder always gets the full range") {
  CHECK_EQ(DEFAULT_MOTOR_SPAN, 250);
  Pwm p = commandToPwm({1, -1, 1}, DEFAULT_MOTOR_SPAN); CHECK_EQ(p.left, 1750); CHECK_EQ(p.right, 1250); CHECK_EQ(p.rudder, 2000);
  p = commandToPwm({0.5f, 0, -1}, DEFAULT_MOTOR_SPAN); CHECK_EQ(p.left, 1625); CHECK_EQ(p.right, 1500); CHECK_EQ(p.rudder, 1000);
  p = commandToPwm({1, 1, 0}); CHECK_EQ(p.left, 2000); CHECK_EQ(p.right, 2000); CHECK_EQ(p.rudder, 1500);
  p = commandToPwm({1, 1, 0}, 0); CHECK_EQ(p.left, 1500);
  p = commandToPwm({1, 1, 0}, 9999); CHECK_EQ(p.left, 2000);
  p = commandToPwm({1, 1, 0}, -50); CHECK_EQ(p.left, 1500);
}

TEST("pwmToChannels drives RC1, RC3, RC6 and leaves every other channel alone") {
  uint16_t ch[8];
  pwmToChannels({1600, 1400, 1700}, ch);
  const uint16_t expected[8] = {1600, RC_CHANNEL_IGNORE, 1400, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE, 1700, RC_CHANNEL_IGNORE, RC_CHANNEL_IGNORE};
  for (int i = 0; i < 8; i++) CHECK_EQ(ch[i], expected[i]);
  rudderNeutralChannels(ch);
  for (int i = 0; i < 8; i++) CHECK_EQ(ch[i], i == 5 ? static_cast<uint16_t>(1500) : RC_CHANNEL_IGNORE);
  CHECK_EQ(RC_CHANNEL_IGNORE, 0xFFFF);
}

TEST("ReversePause: same direction passes through, zero is zero, resuming the same direction is not a reversal") {
  ReversePause p;
  CHECK_EQ(p.apply(0.4f, 1000), 0.4f); CHECK_EQ(p.apply(0.9f, 1020), 0.9f); CHECK_EQ(p.apply(0, 1040), 0.0f); CHECK_EQ(p.apply(0.2f, 1060), 0.2f);
}

TEST("ReversePause: a reversal is held at neutral for 500 ms, then released, and reversing back starts a new pause") {
  CHECK_EQ(REVERSE_PAUSE_MS, 500u);
  ReversePause p;
  CHECK_EQ(p.apply(0.8f, 1000), 0.8f);
  CHECK_EQ(p.apply(-0.8f, 1050), 0.0f); CHECK_EQ(p.apply(-0.8f, 1100), 0.0f); CHECK_EQ(p.apply(-0.8f, 1549), 0.0f);
  CHECK_EQ(p.apply(-0.8f, 1550), -0.8f); CHECK_EQ(p.apply(-0.5f, 1600), -0.5f);
  CHECK_EQ(p.apply(0.5f, 1650), 0.0f); CHECK_EQ(p.apply(0.5f, 2149), 0.0f); CHECK_EQ(p.apply(0.5f, 2150), 0.5f);
}

TEST("ReversePause: first command from rest goes either way; the pause is timed from the first neutral sample") {
  CHECK_EQ(ReversePause{}.apply(-1, 1000), -1.0f);
  ReversePause p;
  p.apply(1, 1000);
  CHECK_EQ(p.apply(0, 1100), 0.0f); CHECK_EQ(p.apply(-1, 1300), 0.0f); CHECK_EQ(p.apply(-1, 1599), 0.0f); CHECK_EQ(p.apply(-1, 1600), -1.0f);
  ReversePause q;
  q.apply(1, 1000); q.apply(0, 1100);
  CHECK_EQ(q.apply(-1, 1700), -1.0f);
}

int main(int argc, char** argv) { return t::runAll(argc, argv); }
